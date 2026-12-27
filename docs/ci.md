# CI 与发布

工作流都在 [`.github/workflows/`](../.github/workflows)。发布一个版本从 GitHub Release 开始：在页面上发布 `v*` release 之后，流水线编译静态二进制并上传到这个 release。只推送标签不会编译，也不会创建 release。

## 合并前的检查

向 `develop` 推送或打开指向 `develop` 的 pull request 时：

| 工作流 | 何时运行 | 做什么 |
| --- | --- | --- |
| [ci.yml](../.github/workflows/ci.yml) | `develop` 的 push 与 pull request | 前端类型检查、单元测试、构建与端到端测试；POSIX 脚本与 `install.sh` 内嵌 unit 同步；Debian GCC（含 ASan/UBSan 与 agent 符号检查）、Clang、带 Mbed TLS 4 的 ASan；Alpine 3.25 静态 musl（`amd64`、`arm64`）及在线冒烟测试。GCC `-fanalyzer` 只记录结果，失败不阻断。 |
| [codeql.yml](../.github/workflows/codeql.yml) | 同上，另加每周定时 | 分析 C/C++ 与 JavaScript/TypeScript。 |
| [dependency-review.yml](../.github/workflows/dependency-review.yml) | 仅 pull request | 依赖变更为 high 及以上时失败。 |

发布门禁只认该提交在 `develop` 上、事件为 push 的成功 `ci.yml` 与 `codeql.yml`。pull request 变绿不够；提交必须已经在 `develop` 上跑过这两条。

## 发布一个版本

1. 确认要发布的提交已在 `develop`，并且上面两项 push 运行都成功。
2. 在 GitHub 上新建 Release。标签使用 `v*`（例如 `v0.2.1`），写好标题和说明，然后发布。先存成草稿再点发布也可以。
3. [release.yml](../.github/workflows/release.yml) 收到 `published` 后开始编译。

这些操作不会启动编译：

- 只把 `v*` 标签推到仓库，没有发布 release
- 保存尚未发布的草稿
- 修改已发布 release 的标题或说明
- 取消发布

`release` 与手动重跑都读取默认分支上的 `release.yml`。触发器改动要先进入 `develop`，再发布 release。

### 流水线

`verify`、`build`、`publish` 按顺序执行。前一步失败时后面不会上传。

1. **verify**。`GITHUB_REF` 必须是 `refs/tags/v*`。该提交在 `develop` 上要有成功的 push `ci.yml` 和 `codeql.yml`。然后重跑前端检查、`packaging/install.sh` 与 OpenRC 脚本的语法检查、ASan/UBSan 和 agent 符号检查。
2. **build**。用 Alpine 3.25 分别打 `linux/amd64` 与 `linux/arm64` 静态 musl 二进制，并记录构建来源。
3. **publish**。生成 `SHA256SUMS` 并校验，再用 `gh release upload --clobber` 传到触发这次运行的 release。发布事件用该 release 的标签；手动重跑用所选标签名。不创建 release，也不改写页面上的标题和说明。

上传的文件：

- `culse-hub-linux-amd64`
- `culse-hub-linux-arm64`
- `culse-agent-linux-amd64`
- `culse-agent-linux-arm64`
- `SHA256SUMS`

同一标签再次发布或重跑成功后，同名文件会被新文件替换。

发布之后、编译结束之前，release 上还没有这些文件。安装脚本下不到 `SHA256SUMS` 或校验失败时会中止，不会装上一半产物。

## 失败后补传

在 Actions 里对 Release 工作流做手动运行，并选中已经存在的 `v*` 标签。编译成功后，产物上传到这个标签对应的 release。没有选中 `v*` 标签时，`verify` 直接失败。这个标签还没有 release 时，上传会失败；手动运行不会新建 release。
