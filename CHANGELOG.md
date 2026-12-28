# 更新日志

## 1.2.0

- 新增发现页所需能力：推荐歌单、歌单分类与广场筛选、私人雷达、每日推荐、私人 FM 与“不喜欢”；新增红心写入、自建歌单创建／编辑／删除及增删曲目，并声明 `recommendations`、`privateFm`、`favorites`、`playlistWrite`，版本升至 `1.2.0`。
- 新增“启用账号写入”适配器设置，默认关闭；关闭时拒绝全部收藏、歌单编辑和“不喜欢”写操作。
- 匿名目录请求与登录共用 Android 设备身份、QIMEI 和匿名会话缓存；搜索改用带 `zzc` 签名的移动端轻量接口，`2001` 限流按来源持续冷却。
- 登录换票保留真实上游错误并在界面说明（如设备数超限）；登录退避跨挑战持久化，不再用原始 Cookie 伪造凭据重试。

## 1.1.1

- 修正 manifest 中的仓库地址。

## 1.1.0

- 曲目、专辑、艺人和歌单封面改为不透明引用并通过 `resolve-cover` 按语义尺寸解析。

## 1.0.1

- 搜索改用移动端接口；轻量接口返回 `2001` 时仅回退一次桌面搜索，最终限流返回 `rateLimited`，不再误报来源不可用。

## 1.0.0

- 升级至 contract 2 / 1.0.0 并导入 transport 1.1.0；移除 manifest 网络宿主声明与 transport／MQTT／密码包装／Cookie jar 的 64KiB 限制。通用 HTTP 不设固定期限，登录 HTTP、WebSocket 连接和 MQTT 握手透传二维码协议剩余期限；HTTP 逐跳跟随重定向并按来源域、Domain、Path 与 Secure 保留中间 Cookie，播放交付最终 URL，MQTT 握手重定向保留有界跟随。MQTT 的 32 事件批次只用于短轮询让出调度，不再限制 SUBACK 前累计消息或帧内包数量。重新生成并锁定依赖。

- 项目代码使用 MIT 许可证，顶层许可证文件统一命名为 License，保留三方许可原文。

- 0.1.1 的 Release ZIP 根目录提供 manifest 和 Component；三方许可位于 licenses/ 下并统一命名为 License。
