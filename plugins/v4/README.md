# 第 4 版插件投稿 / v4 submissions

投稿还没开放。这里是给 Fuyu Next 的插件。Submissions are not open yet. These are the plugins for Fuyu Next.

1. 插件放在你自己的公开 GitHub 仓库，id 写成 `@你的GitHub名/名字`（全小写），清单里写 `repository`，提交 `Cargo.lock`（Rust）或 `package-lock.json`（Node）。SDK 照 `fuyu plugin new` 写的引用就行，市场构建时换成它固定的那一份。
2. `fuyu plugin keygen` 生成一次钥匙，`fuyu plugin sign` 签要发布的提交。
3. 把 `sign` 的输出存成 `plugins/v4/<你的名字>/<插件名>.json`，开 PR，一个 PR 只改这一个文件。插件不在仓库根上时加一行 `"path": "插件所在文件夹"`。出新版本时在 `versions` 里加一项，别的不动。
4. 检查会验签名、从源码构建、在 PR 里贴报告。维护者合并后自动上架。

维护者：删掉一个投稿文件，下次发布时它就离开目录，已经装了的用户照常用。有害的要另外写进 `revoked.v4.json`。

Maintainers: removing a submission takes the plugin out of the index at the next publish; those who installed it keep it. Revoke a harmful one in `revoked.v4.json` as well.
