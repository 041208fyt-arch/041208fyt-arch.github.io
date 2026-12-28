# My Music 更新部署说明

本轮修改同时更新静态页面和 Cloudflare Worker。由于浏览器端不再发送公开可见的 Worker Key，**必须先更新 Worker，再发布 Pages 页面**。

1. 进入仓库的 `music/` 目录，使用 Wrangler 4.36.0 或更新版本部署 Worker。Worker 会在过渡期保留旧请求头名称的 CORS 预检兼容，但不再读取该头的值：

   `npx wrangler@latest deploy`

2. 确认 Worker 已成功部署，再检查健康端点：

   `https://my-music-resolver.theo-music-66fef5.workers.dev/health`

3. 再合并本轮 PR，让 GitHub Pages / Cloudflare Pages 发布新的 `index.html`。

Worker 的 `wrangler.toml` 新增了两个 Rate Limiting API 绑定：普通 API 每个浏览器匿名 ID 每分钟 90 次，音频流每个浏览器匿名 ID 每分钟 240 次。新页面在本机生成并保存随机 ID，避免同一移动网络 / NAT 下多个用户共用 IP 额度。该 ID 不是身份凭证，用户可清除站点数据重置，也可以伪造，因此只是公平分配匿名额度，不是认证或防绕过机制。旧版页面未携带 ID 时仍回退到 IP 限流。Cloudflare 的 Rate Limiting API 是按 Cloudflare 边缘位置近似计数，并非全球严格计数。

旧的 `MUSIC_KEY` secret 不再被 Worker 读取。为支持先部署 Worker、后更新 Pages 的顺序，Worker 暂时允许旧版页面发送 `X-Music-Key` 请求头，但完全忽略其值。确认新版页面发布并且播放正常后，可以从 Cloudflare 删除旧 secret；不要把它重新写回前端代码或提交到仓库。

回归测试在仓库根目录执行：

`npm test --prefix music`
