# OpenIDEA 修改版

基于原项目 [l0ng-ai/openidea](https://github.com/l0ng-ai/openidea) 修改。

- 恢复内置浏览器。网页可以在编辑区打开多个标签，也可以在右侧工具窗口浏览。支持直接输入 `localhost:3000` 或 `www.baidu.com` 这类地址，网页里要求新窗口打开的链接会在新标签页打开。
- 重新打开项目时恢复浏览器标签页的网址。修复了重启后网页白屏、菜单打开时网页消失，以及部分网页反复闪动的问题。
- 按项目保存左右和上下分栏的比例，并扩大分隔条的拖动范围，方便并排查看代码和网页。

## 内置浏览器怎么用

1. 打开一个受信任的本地项目。点击编辑区标签栏的 **+** 新建浏览器标签页，也可以在**查找操作**（Windows / Linux 按 `Ctrl+Shift+A`，macOS 按 `Shift+Command+A`）中搜索**打开浏览器**，打开右侧工具窗口。
2. 在地址栏输入 `localhost:3000` 或 `www.baidu.com`，按 `Enter` 打开。也可以右键点击运行或调试控制台里的本机网址，选择**在浏览器工具窗口中打开**。
3. 要把网页元素作为编程助手的参考，点击**检查元素**，在页面上点选元素，再将它添加到助手草稿。按 `Esc` 可以退出检查。

## 发布与自动更新

应用从本仓库的 [GitHub Releases](https://github.com/Fleetglow/ZH-OpenIDEA/releases) 检查更新，并校验下载包的 Tauri 签名。旧安装包需要手动安装一次切换更新源后的版本。

发布前，在 GitHub Actions 配置变量 `TAURI_SIGNING_PUBLIC_KEY`，填入公钥文件内容，并在 `release` 环境的 Secrets 中配置 `TAURI_SIGNING_PRIVATE_KEY` 和对应的 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。后续更新沿用同一对密钥。用 `pnpm release:prepare <版本号>` 更新应用版本，提交后推送匹配的 `v<版本号>` 标签。发布流程会上传签名安装包和 `latest.json`。
