/**
 * Saving in the iPhone app. A browser download does nothing in the app's web view, so each file goes to
 * the share sheet instead: a print file to a printer app or Files, a poster to Photos ("Save Image").
 * Loaded only inside the app (see `saveBlob` in main.ts); the website never loads this file.
 */
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { base64Pieces } from './pieces';

/** Where a file waits for the share sheet: a folder in the app's cache, emptied before the next file. */
const FOLDER = 'shared';

/** Opens the share sheet with the file. Resolves false when the sheet is closed without choosing anything. */
export async function shareFile(blob: Blob, name: string): Promise<boolean> {
  await Filesystem.rmdir({ path: FOLDER, directory: Directory.Cache, recursive: true }).catch(() => undefined);
  const path = `${FOLDER}/${name}`;
  let first = true;
  for await (const data of base64Pieces(blob)) {
    if (first) await Filesystem.writeFile({ path, data, directory: Directory.Cache, recursive: true });
    else await Filesystem.appendFile({ path, data, directory: Directory.Cache });
    first = false;
  }
  const { uri } = await Filesystem.getUri({ path, directory: Directory.Cache });
  try {
    await Share.share({ files: [uri] });
    return true;
  } catch (err) {
    // closing the sheet rejects with "Share canceled"
    if (/cancel/i.test(err instanceof Error ? err.message : String(err))) return false;
    throw err;
  }
}
