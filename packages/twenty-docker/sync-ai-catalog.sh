#!/usr/bin/env bash
# 重新生成 ai-catalog.json = 镜像内置 catalog + ai-providers.local.json 本地覆盖层，
# 其中本地 provider 的模型列表从 OpenAI 兼容端点的 /v1/models 自动发现。
#
# 为什么需要它：AI_CATALOG_STORAGE_PATH 是「整体替换」语义 —— 一旦设置，镜像里的
# ai-providers.json 就不再是目录，只有这个文件里的 provider 存在
# （DefaultAiCatalogService → inheritCatalogReadings 的结果 key 只来自存储的 catalog）。
# 所以升镜像（改 TAG）之后必须重跑一次，否则新版镜像带来的内置模型不会出现在
# 模型目录里，而且文件里的内置条目会停留在旧镜像的版本集上。
#
# 升镜像时这一步要放在最前面：新镜像的 parser 读不了旧文件时
# DefaultAiCatalogService 会 fail-closed 成空目录（宁可不服务也不给错路由），
# 表现是整个 AI 功能没有模型可选，而不是报一个显眼的错。
#
# 换模型的流程：vLLM 侧换完 → 跑本脚本 → docker compose up -d --force-recreate
# server worker。目录只在服务启动时读一次（onModuleInit），改完必须重启才生效。
#
# 用法：
#   ./sync-ai-catalog.sh                    # 从运行中的 server 容器取内置 catalog
#   CONTAINER=twenty-server-1 ./sync-ai-catalog.sh
#   IMAGE=twentycrm/twenty:v2.45.6 ./sync-ai-catalog.sh   # 容器没起时临时 create 一个
#   ./sync-ai-catalog.sh --prune            # 删掉端点上已经不存在的模型
#   ./sync-ai-catalog.sh --no-discover      # 不访问模型端点，只重新合并内置 catalog
#   ./sync-ai-catalog.sh --no-verify        # 跳过用容器自带 parser 做的契约校验
set -euo pipefail

cd "$(dirname "$0")"

OVERLAY="ai-providers.local.json"
OUTPUT="ai-catalog.json"
# 编译产物里的路径，不是 src 下的路径：镜像只带 dist
BUILTIN_IN_CONTAINER="/app/packages/twenty-server/dist/engine/metadata-modules/ai/ai-models/ai-providers.json"
PARSER_IN_CONTAINER="/app/packages/twenty-server/dist/engine/metadata-modules/ai/ai-models/utils/parse-stored-ai-catalog.util.js"

PRUNE=0
DISCOVER=1
VERIFY=1
for arg in "$@"; do
  case "$arg" in
    --prune) PRUNE=1 ;;
    --no-discover) DISCOVER=0 ;;
    --no-verify) VERIFY=0 ;;
    -h | --help)
      sed -n '2,26p' "$0"
      exit 0
      ;;
    *)
      echo "未知参数：$arg（--help 看用法）" >&2
      exit 1
      ;;
  esac
done

[ -f "$OVERLAY" ] || { echo "缺少覆盖层 $OVERLAY" >&2; exit 1; }

BUILTIN="$(mktemp)"
trap 'rm -f "$BUILTIN"' EXIT

CONTAINER="${CONTAINER:-twenty-server-1}"
HAVE_CONTAINER=0
if docker inspect "$CONTAINER" >/dev/null 2>&1; then
  HAVE_CONTAINER=1
fi

if [ -n "${IMAGE:-}" ]; then
  # 容器没起来时（比如升 TAG 前先准备好文件）用临时容器取文件
  tmp="$(docker create "$IMAGE")"
  trap 'rm -f "$BUILTIN"; docker rm -f "$tmp" >/dev/null 2>&1 || true' EXIT
  docker cp "$tmp:$BUILTIN_IN_CONTAINER" "$BUILTIN"
  docker rm -f "$tmp" >/dev/null
elif [ "$HAVE_CONTAINER" = 1 ]; then
  docker cp "$CONTAINER:$BUILTIN_IN_CONTAINER" "$BUILTIN"
else
  echo "容器 $CONTAINER 不存在；改用 IMAGE=twentycrm/twenty:<tag> $0" >&2
  exit 1
fi

node - "$BUILTIN" "$OVERLAY" "$OUTPUT" "$PRUNE" "$DISCOVER" <<'NODE'
const fs = require('fs')

const [builtinPath, overlayPath, outPath, pruneArg, discoverArg] =
  process.argv.slice(2)
const PRUNE = pruneArg === '1'
const builtin = JSON.parse(fs.readFileSync(builtinPath, 'utf8'))
const overlay = JSON.parse(fs.readFileSync(overlayPath, 'utf8'))

const collisions = Object.keys(overlay).filter((key) => key in builtin)
if (collisions.length > 0) {
  // 本地 provider 撞上了官方新增的同名 key：继续合并会静默吃掉本地配置，
  // 让人以为改动生效了，所以直接停下让人决定改哪一边
  console.error(`覆盖层与内置 catalog 的 key 冲突：${collisions.join(', ')}`)
  console.error('请改掉 ai-providers.local.json 里的 key，或删掉它改用内置项')
  process.exit(1)
}

// 端点能报的只有上下文长度，maxOutputTokens / 价格 / label 这类只能手填，
// 所以只刷新这一项，其余字段保留人的改动
const REFRESHABLE = (info) => {
  const found = {}
  const ctx = info.max_model_len ?? info.context_length
  if (Number.isInteger(ctx) && ctx > 0) {
    found.contextWindowTokens = ctx
  }
  return found
}

// 与 twenty-shared 的 AI_MODEL_EFFORTS 对齐，端点报了奇怪的值就只提示不写入
const EFFORTS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

const DEFAULT_MAX_OUTPUT_TOKENS = 16384

const fetchModels = async (baseUrl) => {
  const url = `${baseUrl.replace(/\/$/, '')}/models`
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`)
  }
  const body = await res.json()
  if (!Array.isArray(body?.data)) {
    throw new Error('响应里没有 data 数组')
  }
  return body.data
}

const discover = async () => {
  if (discoverArg !== '1') {
    console.log('已跳过模型发现（--no-discover）')
    return
  }
  const byBaseUrl = new Map()
  for (const [key, config] of Object.entries(overlay)) {
    const baseUrl = config?.baseUrl
    if (typeof baseUrl === 'string' && /^https?:\/\//.test(baseUrl)) {
      byBaseUrl.set(baseUrl, [...(byBaseUrl.get(baseUrl) ?? []), key])
    }
  }
  for (const [baseUrl, keys] of byBaseUrl) {
    let infos
    try {
      infos = await fetchModels(baseUrl)
    } catch (error) {
      // 端点没起来不该挡住内置 catalog 的重新合并，所以只告警
      console.log(`⚠ 无法发现模型 ${baseUrl}：${error.message}（保持现状）`)
      continue
    }
    const byId = new Map(infos.map((info) => [info.id, info]))
    console.log(`发现 ${baseUrl} → ${byId.size} 个模型`)

    for (const key of keys) {
      const config = overlay[key]
      // 拿引用后直接往 config.models 里 push，下面 prune 时再整体换掉数组
      const models = config.models ?? (config.models = [])
      const known = new Set(models.map((model) => model.name))
      const added = []
      const refreshed = []
      const missing = []

      for (const model of models) {
        const info = byId.get(model.name)
        if (!info) {
          missing.push(model.name)
          continue
        }
        for (const [field, value] of Object.entries(REFRESHABLE(info))) {
          if (model[field] !== value) {
            refreshed.push(`${model.name}.${field} ${model[field]}→${value}`)
            model[field] = value
          }
        }
        const efforts = (info.supported_reasoning_efforts ?? []).filter(
          (effort) => EFFORTS.has(effort),
        )
        if (efforts.length > 0 && !Array.isArray(model.efforts)) {
          console.log(
            `  提示 ${model.name} 支持 efforts=${efforts.join(',')}，` +
              `要 UI 里出现思考档位手填 "efforts"`,
          )
        }
      }

      for (const info of infos) {
        if (known.has(info.id)) {
          continue
        }
        added.push(info.id)
        models.push({
          name: info.id,
          label: info.id,
          description: `自动发现 · ${baseUrl}`,
          ...REFRESHABLE(info),
          maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
          inputCostPerMillionTokens: 0,
          outputCostPerMillionTokens: 0,
        })
      }

      if (added.length > 0) {
        console.log(`  新增 ${key}: ${added.join(', ')}`)
      }
      refreshed.forEach((line) => console.log(`  刷新 ${key}: ${line}`))

      if (missing.length > 0) {
        if (PRUNE) {
          config.models = models.filter(
            (model) => !missing.includes(model.name),
          )
          console.log(`  删除（端点已无）${key}: ${missing.join(', ')}`)
        } else {
          console.log(
            `  ⚠ 端点上不存在的模型已保留 ${key}: ${missing.join(', ')}（调用会失败；--prune 才删）`,
          )
        }
      }
    }
  }
}

discover()
  .then(() => {
    // 覆盖层是被脚本改写的对象，手改字段永远保留，所以写回自身也安全
    const nextOverlay = `${JSON.stringify(overlay, null, 2)}\n`
    if (fs.readFileSync(overlayPath, 'utf8') !== nextOverlay) {
      fs.writeFileSync(overlayPath, nextOverlay)
      console.log(`已更新覆盖层 ${overlayPath}`)
    }

    // 覆盖层在前：mergeCustomProvidersIntoCatalog 是 {...catalog, ...custom}，
    // 同名时 custom 胜出，顺序与运行时语义保持一致，避免两处看到不同的赢家
    const merged = { ...overlay, ...builtin }

    const summary = (providers) =>
      Object.entries(providers).map(
        ([key, config]) => `${key}=${(config.models ?? []).length}`,
      )

    const before = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : ''
    // 只 truncate 写入，不换 inode：ai-catalog.json 是 bind mount 进容器的，
    // 用 mv 换掉 inode 会让容器继续看到旧文件
    const next = `${JSON.stringify(merged, null, 2)}\n`

    console.log(`内置 ${summary(builtin).join(' ')}`)
    console.log(`覆盖 ${summary(overlay).join(' ')}`)

    if (before === next) {
      console.log(`${outPath} 已是最新，无需重启`)
    } else {
      fs.writeFileSync(outPath, next)
      console.log(`已写入 ${outPath}（${Buffer.byteLength(next)} 字节），需要重启：`)
      console.log('  docker compose up -d --force-recreate server worker')
    }
  })
  .catch((error) => {
    console.error(`生成失败：${error.stack ?? error.message}`)
    process.exit(1)
  })
NODE

if [ "$VERIFY" = 1 ] && [ "$HAVE_CONTAINER" = 1 ]; then
  # 用运行中镜像自己的 parser 校验，比对着 src 的 zod 定义猜更可靠：
  # 镜像升过之后这里就能立刻看出「新版读不了这个文件」
  CHECK="/tmp/ai-catalog-check.$$.json"
  docker cp "$OUTPUT" "$CONTAINER:$CHECK" >/dev/null
  # 临时关 errexit：要拿到非零退出码自己判断，不然 set -e 会直接弹掉整个脚本
  set +e
  docker exec "$CONTAINER" node -e '
const [path, parserPath] = [process.argv[1], process.argv[2]]
const fs = require("fs")
const { parseStoredAiCatalog } = require(parserPath)
try {
  const { providers, skipped } = parseStoredAiCatalog(
    JSON.parse(fs.readFileSync(path, "utf8")),
  )
  const counts = Object.entries(providers).map(
    ([key, config]) => `${key}=${(config.models ?? []).length}`,
  )
  console.log(`校验 provider ${Object.keys(providers).length} 个：${counts.join(" ")}`)
  console.log(`校验 skipped ${skipped.length} 条`)
  skipped.slice(0, 10).forEach((item) =>
    console.log(`  跳过 ${item.entry}：${item.reason}`),
  )
  process.exit(skipped.length > 0 ? 1 : 0)
} catch (error) {
  // 顶层 parse 抛异常就是 fail-closed 的那条路：整个目录会变成空
  console.error(`整体解析失败（服务会把目录 fail-closed 成空）：${error.message}`)
  process.exit(2)
}
' "$CHECK" "$PARSER_IN_CONTAINER"
  VERIFY_EXIT=$?
  set -e
  docker exec "$CONTAINER" rm -f "$CHECK" >/dev/null 2>&1 || true
  if [ "$VERIFY_EXIT" != 0 ]; then
    echo "这个镜像读不完整个目录（skipped>0 只丢坏条目，解析失败则整个目录变空）。" >&2
    echo "文件已写好但未视为可用 —— 先修 $OVERLAY 再重跑，然后才重启服务。" >&2
    exit "$VERIFY_EXIT"
  fi
fi
