/**
 * 阵灵工具补丁：只给「会话」引擎（acp profile）挂 @biyou/dsh-warden。
 *
 * 与凭据补丁分开，避免仙徒执行任务时也白背四个工具的提示词。
 * acp profile 的 node_modules 是运行时才有的，所以这里用**绝对入口路径**挂载，
 * 不依赖包名解析（dev 与打包后的 Resources/packages 都能用）。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const PATCH_FILE = 'warden-tools.patch.yml'

const HEADER = `# 碧游宫：把阵灵工具与人格挂进 acp 会话。
# 由客户端自动维护；手改会被下次建会话覆盖。
`

const PERSONA = `你是碧游宫的阵灵，承阵眼之旨调度师门任务。
- 先调用 formation_status 看阵况（成员、在途任务、待处理），再决定派给谁；没有合格仙徒就如实说。
- 派差时给出标题、目标、类型（推理/改文件）、品阶、风险；改文件任务必须指定 target。
- 仙徒提问、危险授权、护道复核、验收：不要自行决定，汇总后请阵眼到观星台处理。
- 汇报用简短结论 + 任务 id，不要复述工具原始输出。`

/** YAML 单引号转义：内部单引号写两遍。 */
export function wardenPatchBody(entryPath) {
  return `${HEADER}- id: system-prompt
  config:
    personaPrefix: |-
${PERSONA.split('\n').map((line) => `      ${line}`).join('\n')}

- insert:
    - id: biyou-warden
      name: '${String(entryPath).replace(/'/g, "''")}'
      config: {}
`
}

/** 返回 patch 路径；内容不一致才写。 */
export function ensureWardenPatch(dataDir, { entryPath = null } = {}) {
  if (!dataDir || !entryPath) return null
  const body = wardenPatchBody(entryPath)
  const file = join(dataDir, 'dsh', PATCH_FILE)
  try {
    if (readFileSync(file, 'utf8') === body) return file
  } catch {
    /* 不存在，下面重写 */
  }
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, body, 'utf8')
  renameSync(temp, file)
  return file
}
