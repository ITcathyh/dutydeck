import { createConfigReader } from '@dutydeck/storage/helpers';
import Database from 'better-sqlite3';

/** 只读打开数据库取一项配置，不要求服务在运行。 */
export function readConfigValue(path: string, key: string): string | undefined {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return createConfigReader(db).get(key);
  } finally {
    db.close();
  }
}
export const readAccessToken = (path: string) => readConfigValue(path, 'auth.accessToken')?.trim();
