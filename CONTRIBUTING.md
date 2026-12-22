# 提交插件 / Submitting a plugin

这个仓库是浮屿的插件市场。插件、动作、主题都靠向这里开 PR 上架。完整的作者文档在官网：[fuyu.tix.xin/docs](https://fuyu.tix.xin/docs/)（中文版 [fuyu.tix.xin/zh/docs](https://fuyu.tix.xin/zh/docs/)），这一页只讲在本仓库里要做什么。

English summary at the end.

## 上架之前

- 读一遍[市场规则](https://fuyu.tix.xin/docs/market-rules/)：提交就是同意。
- 插件名是 `@<作用域>/<名字>`，作用域是源码仓库所有者（GitHub 账号或组织）的小写。你要拥有这个仓库，或者是那个组织的公开成员。`@fuyu/*` 留给官方插件。
- 源码仓库在 GitHub 上、公开，`package.json` 写了 `license`，`repository` 指向这个仓库。
- 有依赖时必须提交 `package-lock.json`（`lockfileVersion` 2 或 3），依赖只能来自 `registry.npmjs.org` 并带 `sha512` 校验，不能是 git、本地路径或别的锁文件。市场用 `npm ci --ignore-scripts` 安装，不跑安装脚本，你的 `.npmrc` 不生效。
- 本地先跑 `npx fuyu-plugin check --market` 和 `npx fuyu-plugin review <上一版的提交> <这次的提交>`，看到的就是 PR 上的报告。

新插件用 `npm create fuyu-plugin@latest` 起步，开发、调试和测试见[作者文档](https://fuyu.tix.xin/docs/)。

## 提交插件

**你不用自己打包，也不用发 Release**：交一个提交号，市场从这个提交的源码构建出 `.fuyu`，用户装的就是市场构建的包。细节见[发布](https://fuyu.tix.xin/docs/publish/)。

### 一条命令

装好并登录 [`gh`](https://cli.github.com/)，在插件文件夹里：

```bash
npx fuyu-plugin keygen            # 只做一次，私钥留在你自己的电脑上
git push                          # 市场按提交号取源码，提交要先在 GitHub 上
npx fuyu-plugin publish --dry-run # 先看一眼要提交的文件和 PR
npx fuyu-plugin publish
```

`publish` 会先跑 `check --market`，给提交签名，在提交文件里加上这一版，再向本仓库开 PR（你没有写权限时先 fork）。

### 手动提交

1. `npx fuyu-plugin sign --commit <提交号>`，记下它打印的 `version`、`repository`、`commit`、`authorSignature`。
2. 开 PR，只新增或修改**一个文件** `plugins/v3/<作用域>/<名字>.json`，在 `versions` 末尾加一行：

```json
{
  "name": "@someone/weather",
  "path": "plugins/weather",
  "authorKeys": [{ "keyId": "…", "publicKey": "…" }],
  "versions": [
    { "version": "1.0.0", "repository": "https://github.com/someone/fuyu-weather", "commit": "<40 位提交号>", "authorSignature": { "keyId": "…", "signature": "…" } }
  ]
}
```

- `path` 是插件在仓库里的文件夹，在仓库根目录时不写。
- `authorKeys` 第一次写 `keygen` 打印的公钥，之后只能加不能删。
- 已经上架的那一行谁都不能改，同一个版本号不能换提交再交一次，有问题就发新版本号。
- 删版本、删密钥、删文件、标紧急（`urgent`）、改别人的条目和提交或修改官方插件 `@fuyu/*` 只有维护者能做。维护者是仓库所有者和 `market/v3/maintainers.json` 里的人，仓库协作者不算。
- 换了作者密钥（新密钥没有被上一版的密钥背书）或换了仓库的版本，要维护者放行带它进来的 PR 才会上架；自动批准不算。首次上架要仓库的主人自己开 PR、自己推提交，否则也要维护者放行。这样的 PR 只改自己的提交文件，不要让别人往里推提交。

### PR 检查和审核

检查在没有任何密钥、只读权限的任务里按提交号取你的源码，用固定版本的工具和市场的构建设置构建，和上一个上架的版本对比，把报告贴在 PR 上：

- 🟢 绿：和上一版比没有值得注意的变化；
- 🟡 黄：多了 Node 能力、网络地址、子进程、依赖这类变化，或者是第一次上架，维护者看过源码再批准；
- 🔴 红：不会上架。改好后发新提交、新版本号再提交。

检查还会把构建好的插件放进不能联网、不能运行程序、只能读自己文件夹的 Node 里试运行一次，新出现的地址、文件、程序记成黄档交给维护者，不挡上架。每一项看什么见[审核看什么](https://fuyu.tix.xin/docs/review/)。

本仓库的协作者和 `market/v3/trusted-authors.json` 里的信任作者给**自己已上架的插件**发绿档新版本时，检查通过后由 `Approve routine v3 updates` 自动批准，作者自己合入；信任作者的首次上架和黄档也自动批准。换密钥、换仓库或换文件夹仍要维护者批。批准只认检查过的那个提交，再推送会撤销。

### 合入之后

市场重新构建这个版本，发到本仓库的 Releases（标签 `v3.<作用域>.<名字>@<版本>`，附件是 `.fuyu`、图标和截图），几分钟后签名的 `index.v3.json` 更新。已经装了的用户在上架 3 天后自动更新（冷静期），维护者标了紧急的版本不等。

## 提交动作（`.fuyu-action.json`）

「动作」是浮屿里不写代码、由几个步骤拼成的小功能，**不用构建、不用发 Release、不用提交号**：PR 里的文件就是动作本身。作者文档见[上架一个动作](https://github.com/TixXin/fuyu/blob/main/docs/plugins/actions.md)。

1. 在浮屿的 设置 → 动作 里做好并试过，用「导出文件」得到 `.fuyuaction`，内容不动，改名成下面的路径。上架前把 `local/…` 的 id 换成你的名字，补上 `version`、中英文的 `title` 和 `description`、`engines.fuyu`。
2. 开 PR，新增或修改一个文件 `actions/<你的 GitHub 用户名>/<名字>.fuyu-action.json`：
   - 文件里的 `id` 必须是 `@<GitHub 用户名的小写>/<名字>`，和文件位置对上；
   - 文件必须是**两格缩进的 JSON，结尾一个换行**（「导出文件」就是这样写的），上架后岛上按 SHA-256 认版本；
   - 只能改自己用户名下的文件夹，`actions/fuyu/` 和删除动作只有维护者能做；
   - 发新版本：直接改这个文件，把 `version` 调高。
3. PR 检查校验格式，推出风险等级和「它会做什么」，和已上架的最新版本对比后分档：
   - 🟢 绿：只有无 / 低风险步骤，而且没有比上一版多连域名、多调插件、多用 AI 或密钥；
   - 🟡 黄：有联网、AI、调插件命令这类中风险步骤，或者第一次上架，或者比上一版多了域名、插件、密钥或 AI；
   - 🔴 红：不会上架。格式不对（网址的域名必须写死）、不是两格缩进、`id` 和位置对不上、版本号不比上一版新，或者带「运行程序」（`run`）步骤。
4. 协作者和信任作者更新自己已上架的动作、而且是绿档时自动批准；黄档和红档都要维护者处理。
5. 合入后这一版写进 `index.v3.json`，地址钉在把它带进 `main` 的那个提交上；岛屿在 3 天后自动更新到它。

## 套装

套装（`bundles/<id>.json`，市场页和首次引导里「一次装上几个」的那一组）由维护者维护，目前只收官方插件，不接受第三方提交；想推荐一组搭配，开 issue 说明。

## 精选和安装量

- **精选**（`market/v3/curation.json`）由维护者维护：`recommended`（维护者推荐）排在官方插件后面，带「维护者推荐」标识和一句说明；`verified`（已核查）表示维护者读过它的代码。作者不能在提交里自己填，想推荐某个插件就开 issue。
- **安装量**不用提交：每天重建 `index.v3.json` 时，按本仓库 Releases 里这个插件已上架各版本 `.fuyu` 的下载次数相加（走镜像的下载也算），每个版本扣掉刚发布时自动化下的那几次。岛屿不为统计发任何请求。

## 提交主题

主题只描述岛屿长什么样，不含尺寸和布局，也不运行代码，所以不需要构建，也不需要签名。开一个 PR，只新增 `themes/<id>.json`：

```json
{
  "id": "yourname.dusk",
  "name": { "zh-CN": "黄昏", "en": "Dusk" },
  "description": { "zh-CN": "一句话说明（可省略）", "en": "One line (optional)" },
  "author": "your-github-login",
  "appearance": {
    "appearanceMode": "classic",
    "islandBackgroundColor": "#1b1020",
    "pulseColor": "#ff9a5a",
    "islandCornerRadius": 24
  }
}
```

- `id`：3–64 个小写字母、数字、点或连字符，文件名必须是 `<id>.json`。
- `author` 必须是你自己的 GitHub 账号；别人的主题只有原作者能改。
- `appearance` 只能有这些字段：`appearanceMode`（`classic` / `liquidGlass`）、`fontFamily`（`system` / `pixel`）、`glassIntensity`（25–100）、`opacity`（50–100）、`topFilletRadius`（0–12）、`islandCornerRadius`（16–40）、`islandCornerShape`（`squircle` / `round`）、`taskTextColor`、`pulseColor`、`islandBackgroundColor`（`#rrggbb`）、`pulseBrightness`（50–160）、`jellyfishStyle`（水母画风：`vector` 矢量 / `flat` 扁平 / `sticker` 描边 / `mono` 单色 / `neon` 霓虹 / `chunky` 大颗粒 / `fine` 精细）。没写的字段保持用户自己的设置。
- `jellyfishStyle` 只在画风是主题的一部分时才写（比如像素风的主题配像素水母）；还不认识这个字段的旧版岛屿会忽略它。
- 最简单的办法：在岛屿的 设置 → 主题 里调好，导出主题文件，把里面的 `appearance` 抄过来。

PR 检查会校验格式和作者；合并后 `themes.json` 自动更新，岛屿的 设置 → 主题市场 下次打开就能看到。

## 下架与问题报告

发现插件或动作有问题，请用 issue 模板「报告插件问题」。维护者把有问题的版本写进 `revoked.v3.json`，已安装的岛屿在下次刷新市场时停用或卸载它。

## 旧版插件

2026-11 之前的旧版插件（顶层 `plugins/*.json` 那一套）已经下线：那些文件冻结了，只留给旧版浮屿读，不再接受新插件或新版本。旧插件要按[从旧版插件迁移](https://fuyu.tix.xin/docs/migrate-from-v2/)重写成现在的插件，再按上面的步骤提交。

## English summary

Full author docs: [fuyu.tix.xin/docs](https://fuyu.tix.xin/docs/).

**Plugins** (`@scope/name`, where scope is the lowercase owner of the public source repository, which you must own or be a public member of; `@fuyu/*` is for official plugins). You do not pack the plugin or publish a release: you hand in a commit and the market builds the `.fuyu` from that commit's source.

1. Dependencies only from registry.npmjs.org, locked by a committed `package-lock.json` (the market runs `npm ci --ignore-scripts`). Run `npx fuyu-plugin check --market` and `npx fuyu-plugin review <last listed commit> <this commit>` to see what the pull request will report.
2. Run `npx fuyu-plugin keygen` once, push the version, then `npx fuyu-plugin publish`: it checks, signs the commit, adds the version to `plugins/v3/<scope>/<name>.json` and opens the pull request (forking first if needed). By hand: `npx fuyu-plugin sign --commit <sha>` and add its `version`, `repository`, `commit` and `authorSignature` as the last line of `versions`, with your public key in `authorKeys` the first time. A listed line can never change; ship a new version instead.
3. The check builds the commit with pinned tools and no secrets, compares it with the last listed version and posts a green, yellow or red report; red is never listed. It also dry-runs the build with no network, no programs and no files outside the plugin; new addresses, files or programs are yellow for a maintainer and never block a listing. Collaborators' and trusted authors' green updates of their own plugins are approved automatically. Only the maintainers (the repository's owner and `market/v3/maintainers.json`; being a collaborator is not enough) remove versions or keys, mark `urgent`, or change other authors' or official entries.
4. Once merged, the market rebuilds the version, publishes it to this repository's releases and signs `index.v3.json`; islands update to it by themselves 3 days later. A version signed by a new key that no listed key endorsed, or from another repository, is listed only once a maintainer let its pull request in (an automatic approval does not count); so is a first listing that the repository's owner did not open and push themselves. Keep such a pull request to your own submission files and let no one else push to it.

**Actions** (`actions/<login>/<name>.fuyu-action.json`, id `@<login>/<name>`): export the action from the island, keep its content (two-space JSON, one trailing newline), bump `version` for each new one. The check rates it green, yellow or red against the newest listed version; red (bad format, a domain that is not written out, a `run` step, an id that does not match its place, a version that is not newer) is never listed.

**Bundles** (`bundles/<id>.json`) are kept by the maintainers and hold only official plugins; open an issue to suggest one.

**Curation and install counts**: `market/v3/curation.json` is kept by the maintainers. `recommended` puts a plugin right after the official ones with a "recommended by the maintainers" mark and a short note; `verified` means a maintainer has read its code. Authors cannot ask for it in a submission; open an issue to suggest a plugin. Install counts are not submitted: every daily rebuild of `index.v3.json` adds up the downloads of the `.fuyu` files of a plugin's listed versions from this repository's releases (mirrors included), less the few automated downloads of each new version. The island sends nothing to count them.

**Themes**: add `themes/<id>.json` (format above); `author` must be your GitHub login.

**Problems**: use the "report a plugin" issue template; maintainers revoke versions through `revoked.v3.json`.

**Old plugins**: the top-level `plugins/*.json` files of the old plugin format are frozen for old islands and take no new plugins or versions. Port old plugins first: [Migrating from the old plugins](https://fuyu.tix.xin/docs/migrate-from-v2/).
