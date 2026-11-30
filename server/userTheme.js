// The user's own stylesheet, loaded by the dashboard after hooked's styles.
import fs from 'node:fs';
import path from 'node:path';
import { HOOKED_DIR } from './config.js';

const USER_THEME_FILE = path.join(HOOKED_DIR, 'theme.css');

// null when the file does not exist: the dashboard still gets an empty stylesheet.
function readUserTheme() {
  try {
    const st = fs.statSync(USER_THEME_FILE);
    return { css: fs.readFileSync(USER_THEME_FILE, 'utf8'), etag: `W/"${st.size}-${Math.floor(st.mtimeMs)}"` };
  } catch {
    return null;
  }
}

export { USER_THEME_FILE, readUserTheme };
