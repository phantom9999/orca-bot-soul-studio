# Repository Agent Guidelines (`orca-bot-soul-studio`)

> 本文档为本仓库的统一 AI Agent 规范源文件，供 **Codex**（读取 `AGENTS.md`）、**Antigravity / Gemini CLI**（读取 `AGENTS.md` / `GEMINI.md`）与 **Claude Code**（通过软链 `CLAUDE.md -> AGENTS.md` 读取）共同遵守。
>
> 请仅修改 `AGENTS.md`，不要解除 `CLAUDE.md` 和 `GEMINI.md` 的相对软链关系。

---

## Git Tag 与版本发布规范

### 1. Tag 命名规范（SemVer 2.0.0）

所有发布版本 Tag 必须使用小写 `v` 前缀的语义化版本号：`v<major>.<minor>.<patch>`（例如 `v1.0.0`、`v1.3.0`、`v1.3.1`）。

- **`PATCH`（`vX.Y.Z+1`）**：Bug 修复、插件清单元数据修正（例如调整 `engines.orca` 最低版本）、文案/测试修正等不新增功能的修复发布。
- **`MINOR`（`vX.Y+1.0`）**：向下兼容的新功能、新交互或能力增强。
- **`MAJOR`（`vX+1.0.0`）**：不兼容的 manifest 结构、配置项或核心行为变更。

### 2. Tag 不可变原则（严禁覆盖已发布 Tag）

- **禁止**使用 `git tag -f` 或 `git push --force` 覆盖、删除或复用已经推送到远端的版本 Tag。
- 若 Orca 插件注册或官方校验器（`pnpm validate:plugin`）在某个 Tag 上报错，**必须**在 `main` 上修复问题、递增版本号（通常递增 `PATCH`），并推送新的版本 Tag（如 `v1.3.0` → `v1.3.1`）。

### 3. 版本号强一致要求

每次发版打 Tag 前，以下三处版本号必须严格一致（Tag 去掉前缀 `v` 后等于文件内的 `version`）：

1. `orca-plugin.json` 中的 `"version"`
2. `package.json` 中的 `"version"`
3. Git Tag：`v<version>`

### 4. 打 Tag 前必检清单

在创建并推送版本 Tag 之前，必须确认以下所有检查均通过：

1. **Orca 引擎版本下限匹配 Capabilities**：
   - `orca-plugin.json` 的 `engines.orca` 必须大于或等于所声明全部 `capabilities`、manifest 字段与内置能力所需的最低 Orca 版本。
   - 例如：声明 `{ "kind": "workspace:write" }` 时，`engines.orca` 必须至少为 `>=1.4.248`。
2. **Manifest 资产与合规检查**：
   - 不包含已废弃字段（如顶层 `publisher`）。
   - `icon`、`cover`、`screenshots` 均存在且满足 Orca 体积限制。
3. **自动化测试全部通过**：
   - 执行 `npm test`，所有用例（含 `tests/markdown-and-manifest.test.ts` 中的版本同步与 `engines.orca` 下限校验）必须全部通过。
4. **Orca 官方校验器（如本地环境可用）**：
   - 若已安装 `orca` CLI：执行 `orca plugin validate .`。
   - 若本地有 `stablyai/orca` 检出目录：执行 `pnpm validate:plugin <path-to-orca-bot-soul-studio>`。

### 5. 标准发版与打 Tag 流程

仅从 `main` 分支最新且干净的工作区发版：

```bash
# 1. 确认分支与工作区状态
git status

# 2. 同步更新 orca-plugin.json 和 package.json 的 version（以及相关修复/变更）

# 3. 运行全部测试
npm test

# 4. 提交变更（提交信息包含目标版本号）
git add orca-plugin.json package.json ...
git commit -m "chore: release vX.Y.Z"
# 或修复发布：git commit -m "fix: <summary> and release vX.Y.Z"

# 5. 创建版本 Tag
git tag vX.Y.Z

# 6. 同时推送 main 分支与新 Tag
git push origin main vX.Y.Z
```

### 6. 非发版变更原则

- 仅涉及仓库内部文档、Agent 规范（如本文件）或与插件运行时/清单无关的维护提交，直接提交并推送到 `main` 即可，**无需**为此单独递增版本号或打新的发布 Tag。
