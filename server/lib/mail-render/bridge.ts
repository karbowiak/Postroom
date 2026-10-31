import { createHash } from 'node:crypto'
import { mailKeyboardBridge } from './keyboard'
import { installMailContrast } from './contrast'

// No message content is interpolated into this trusted script. CSP pins the
// complete source, including readability adjustments and keyboard navigation.
export const mailFrameBridge = `${mailKeyboardBridge}\n(${installMailContrast.toString()})();`
export const mailFrameCspSource = `'sha256-${createHash('sha256').update(mailFrameBridge).digest('base64')}'`
