// Bundled into web/vendor/qrcode.js by build.sh (qrcode-generator, MIT).
import qrcode from 'qrcode-generator';
qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];
export default qrcode;
