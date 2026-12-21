// Shamrock 2 browser WebAssembly bridge for github.com/tailscale/tailcat.
// Exposes globalThis.tailcatListen and globalThis.tailcatDial with leak-free
// js.Func lifecycle cleanup and cancellable dials.
//
//go:build js && wasm

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"sync"
	"syscall/js"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

func main() {
	js.Global().Set("tailcatListen", js.FuncOf(tailcatListen))
	js.Global().Set("tailcatDial", js.FuncOf(tailcatDial))
	if f := js.Global().Get("onTailcatReady"); f.Type() == js.TypeFunction {
		f.Invoke()
	}
	select {}
}

func tailcatListen(this js.Value, args []js.Value) any {
	if len(args) != 1 || args[0].Type() != js.TypeObject {
		return rejectedPromise(errors.New("tailcatListen requires an options object"))
	}
	opts := args[0]
	onConnection := opts.Get("onConnection")
	derpMapURL := optString(opts, "derpMapURL")
	keyJSON := optString(opts, "privateKey")
	logf := optLogf(opts)
	return makePromise(func() (any, error) {
		if onConnection.Type() != js.TypeFunction {
			return nil, errors.New("onConnection function is required")
		}
		if derpMapURL == "" {
			return nil, errors.New("derpMapURL is required")
		}
		pk := &tailcat.PrivateKey{}
		if keyJSON != "" {
			if err := json.Unmarshal([]byte(keyJSON), pk); err != nil {
				return nil, fmt.Errorf("parsing privateKey: %w", err)
			}
		} else {
			pk = tailcat.NewPrivateKey()
			pk.Public.RegionID = -1
		}
		if pk.Public.PresharedKey.IsZero() {
			pk.Public.PresharedKey = tailcat.NewPresharedKey()
		}

		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		ci := pk.Public
		if err := ci.Expand(ctx, tailcat.ExpandForServer, tailcat.DERPMapURL(derpMapURL)); err != nil {
			return nil, fmt.Errorf("Expand: %w", err)
		}
		reg := ci.Region[0]
		if keyJSON == "" {
			pk.Public.RegionID = reg.RegionID
		}
		addr := pk.Public.Addr()
		keyOut, err := json.Marshal(pk)
		if err != nil {
			return nil, err
		}

		srv := &tailcat.Server{
			Key:          pk.Private,
			PresharedKey: pk.Public.PresharedKey,
			Logf:         logf,
			Region:       reg,
		}
		srv.OnTCP = func(port uint16) (handler func(net.Conn)) {
			return func(c net.Conn) {
				onConnection.Invoke(makeJSConn(c, port, nil))
			}
		}
		if err := srv.Start(); err != nil {
			srv.Close()
			return nil, fmt.Errorf("Server.Start: %w", err)
		}

		var closeOnce sync.Once
		var closeFn js.Func
		closeFn = js.FuncOf(func(this js.Value, args []js.Value) any {
			closeOnce.Do(func() {
				go func() {
					srv.Close()
					closeFn.Release()
				}()
			})
			return nil
		})
		return map[string]any{
			"addr":           string(addr),
			"privateKeyJSON": string(keyOut),
			"close":          closeFn,
		}, nil
	})
}

// tailcatDial starts a cancellable dial to a remote tailcat listener.
// Returns { promise: Promise<Conn>, cancel: () => void }.
func tailcatDial(this js.Value, args []js.Value) any {
	if len(args) != 1 || args[0].Type() != js.TypeObject {
		return map[string]any{
			"promise": rejectedPromise(errors.New("tailcatDial requires an options object")),
			"cancel":  js.Undefined(),
		}
	}
	opts := args[0]
	addr := optString(opts, "addr")
	derpMapURL := optString(opts, "derpMapURL")
	keyJSON := optString(opts, "privateKey")
	logf := optLogf(opts)
	port := uint16(1)
	if p := opts.Get("port"); p.Type() == js.TypeNumber {
		port = uint16(p.Int())
	}
	timeout := 30 * time.Second
	if ms := opts.Get("timeoutMs"); ms.Type() == js.TypeNumber && ms.Int() > 0 {
		timeout = time.Duration(ms.Int()) * time.Millisecond
	}

	ctx, cancelCtx := context.WithTimeout(context.Background(), timeout)
	var cancelOnce sync.Once
	var cancelFn js.Func
	releaseCancel := func() {
		cancelOnce.Do(func() {
			cancelCtx()
			cancelFn.Release()
		})
	}
	cancelFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		cancelCtx()
		return nil
	})

	p := makePromise(func() (any, error) {
		defer releaseCancel()
		if addr == "" {
			return nil, errors.New("addr is required")
		}
		priv := key.NewNode()
		if keyJSON != "" {
			var pk tailcat.PrivateKey
			if err := json.Unmarshal([]byte(keyJSON), &pk); err != nil {
				return nil, fmt.Errorf("parsing privateKey: %w", err)
			}
			priv = pk.Private
		}
		cl := &tailcat.Client{
			Server:     tailcat.Addr(addr),
			Key:        priv,
			Logf:       logf,
			DERPMapURL: derpMapURL,
		}
		if err := pingUntil(ctx, cl); err != nil {
			cl.Close()
			return nil, err
		}
		c, err := cl.DialTCPPort(ctx, port)
		if err != nil {
			cl.Close()
			return nil, fmt.Errorf("DialTCPPort: %w", err)
		}
		return makeJSConn(c, port, func() { cl.Close() }), nil
	})
	return map[string]any{
		"promise": p,
		"cancel":  cancelFn,
	}
}

func pingUntil(ctx context.Context, cl *tailcat.Client) error {
	for {
		pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_, err := cl.Ping(pctx)
		cancel()
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return fmt.Errorf("ping: %w", ctx.Err())
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("ping: %w", ctx.Err())
		case <-time.After(300 * time.Millisecond):
		}
	}
}

func makeJSConn(c net.Conn, port uint16, onClose func()) js.Value {
	buf := make([]byte, 64<<10)
	var closeOnce sync.Once
	var closed bool
	var mu sync.Mutex
	var readFn, writeFn, closeWriteFn, closeFn js.Func

	releaseAll := func() {
		readFn.Release()
		writeFn.Release()
		closeWriteFn.Release()
		closeFn.Release()
	}

	readFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		return makePromise(func() (any, error) {
			n, err := c.Read(buf)
			if n > 0 {
				u8 := js.Global().Get("Uint8Array").New(n)
				js.CopyBytesToJS(u8, buf[:n])
				return u8, nil
			}
			if err == nil || errors.Is(err, io.EOF) {
				return js.Null(), nil
			}
			return nil, err
		})
	})

	writeFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		if len(args) != 1 {
			return rejectedPromise(errors.New("write requires a Uint8Array"))
		}
		b := make([]byte, args[0].Get("length").Int())
		js.CopyBytesToGo(b, args[0])
		return makePromise(func() (any, error) {
			mu.Lock()
			isClosed := closed
			mu.Unlock()
			if isClosed {
				return nil, net.ErrClosed
			}
			if _, err := c.Write(b); err != nil {
				return nil, err
			}
			return js.Undefined(), nil
		})
	})

	closeWriteFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		return makePromise(func() (any, error) {
			cw, ok := c.(interface{ CloseWrite() error })
			if !ok {
				return nil, errors.New("connection does not support half-close")
			}
			if err := cw.CloseWrite(); err != nil {
				return nil, err
			}
			return js.Undefined(), nil
		})
	})

	closeFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		closeOnce.Do(func() {
			mu.Lock()
			closed = true
			mu.Unlock()
			go func() {
				c.Close()
				if onClose != nil {
					onClose()
				}
				// Defer release slightly so any in-flight synchronous JS invoke settles.
				time.AfterFunc(100*time.Millisecond, releaseAll)
			}()
		})
		return nil
	})

	return js.ValueOf(map[string]any{
		"port":       int(port),
		"read":       readFn,
		"write":      writeFn,
		"closeWrite": closeWriteFn,
		"close":      closeFn,
	})
}

func optString(v js.Value, name string) string {
	if p := v.Get(name); p.Type() == js.TypeString {
		return p.String()
	}
	return ""
}

func optLogf(v js.Value) logger.Logf {
	if v.Get("verbose").Truthy() {
		return log.Printf
	}
	return logger.Discard
}

func makePromise(f func() (any, error)) js.Value {
	handler := js.FuncOf(func(this js.Value, args []js.Value) any {
		resolve, reject := args[0], args[1]
		go func() {
			if res, err := f(); err == nil {
				resolve.Invoke(res)
			} else {
				reject.Invoke(js.Global().Get("Error").New(err.Error()))
			}
		}()
		return nil
	})
	defer handler.Release()
	return js.Global().Get("Promise").New(handler)
}

func rejectedPromise(err error) js.Value {
	return js.Global().Get("Promise").Call("reject", js.Global().Get("Error").New(err.Error()))
}
