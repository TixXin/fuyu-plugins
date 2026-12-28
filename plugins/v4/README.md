# 第 4 版插件投稿 / v4 submissions

投稿还没开放。这里是给新版浮屿的插件。Submissions are not open yet.

1. 插件放在你自己的公开仓库，id 写成 `@你的GitHub名/名字`，提交 `Cargo.lock`（Rust）或 `package-lock.json`（Node）。SDK 按版本号引用（`fuyu-plugin = "0.1.0"`、`"@fuyu/plugin": "0.1.0"`），市场构建时换成它固定的那一份。
2. `fuyu plugin keygen` 生成一次钥匙，`fuyu plugin sign` 签要发布的提交。
3. 把 `sign` 的输出存成 `plugins/v4/<你的名字>/<插件名>.json`，开 PR。插件不在仓库根上时加一行 `"path": "插件所在文件夹"`。出新版本时在 `versions` 里加一项。
4. 检查会验签名、从源码构建、在 PR 里贴报告。维护者合并后自动上架。
