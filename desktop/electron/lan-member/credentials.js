/**
 * headless 执行器的凭据桥。
 *
 * dsh 的 headless profile 默认证件全部关闭（不读 GUI 保存的登录态）。dsh 文档给的
 * 恢复方式就是加一层 patch：把 credentials / authorization / deepseek-account 打开。
 * 这里生成并维护这个 patch，交给 `dsh --patch <file>`。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const PATCH_FILE = 'headless-credentials.patch.yml'

const PATCH_BODY = `# 碧游宫：让 headless 执行器复用 GUI 已保存的凭据。
# 由客户端自动维护；手改会被下次入阵覆盖。
- id: credentials
  disabled: false
- id: authorization
  disabled: false
- id: deepseek-account
  disabled: false
`

/** 返回 patch 路径；内容不一致才写，避免每次入阵都动文件。 */
export function ensureHeadlessCredentialsPatch(dataDir) {
  if (!dataDir) return null
  const file = join(dataDir, 'dsh', PATCH_FILE)
  try {
    if (readFileSync(file, 'utf8') === PATCH_BODY) return file
  } catch {
    /* 不存在或读不了，下面重写 */
  }
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, PATCH_BODY, 'utf8')
  renameSync(temp, file)
  return file
}

export { PATCH_BODY as HEADLESS_CREDENTIALS_PATCH }
