# P6 网页叠加与集成

「广场航拍拼接与局部视频更新」课题里 P6（网页叠加与集成）的交付，负责人白皓元、许炯。仓库 `hybhy/topic2`。

网页先加载广场全景 JPG，播放时把 P4 校正、P5 发布的 10 秒录像按四个角点透视贴合到底图上，显示四个顶点坐标；播放结束、断流或底图版本不符时撤掉视频层，恢复完整底图。只用 Node 和浏览器标准库，没有任何第三方依赖。

**交付包在 [`P6_delivery/`](P6_delivery/)**：使用说明、演示录屏、截图，先看 [P6_delivery/README.md](P6_delivery/README.md)。

## 快速开始

需要 Node 20 以上。

```bash
# 方式一：真实素材。底图是 P2 的正式底图（data/local 里），视频是 P4 的成片（本地文件），
#         四角是 P4 的原值。接口用内置的 P5 模拟，不依赖 P5 服务。
npm run mock:real            # = node server/main.mjs --mock --real，开在 5173

# 方式二：合成素材。自动生成一张 10000×8000 的样例底图，视频是合成画面（网格、移动目标、四角字母）。
npm run mock                 # = node server/main.mjs --mock

# 方式三：转发给真实的 P5 服务（联调用；浏览器要能访问 10.64.1.200 的 8889/TCP 和 8189/UDP）。
npm start                    # = node server/main.mjs --api http://10.64.1.200:8080
```

然后用浏览器打开 <http://10.64.1.200:5173/>（方式一、二在同一台机器上时；方式三的页面经 `/p5/` 转发 P5 的接口）。常用参数：`--port 端口`、`--host 地址`、`--fault version|corners|nocorners`（仅 mock：启动时就模拟异常）。

鼠标滚轮 / 双指缩放，拖动平移，双击放大，快捷键 `+` `-` `0` 方向键，空格播放/重播。

### 真实素材模式里有什么

`data/local/`（**进仓库**，18 MB，是要交付的一部分）：

| 文件 | 来源 |
|---|---|
| `base_map.jpg` + `map.json` | P2 交付的底图 `base_map.jpg`，5501×4469，SHA-256 `c282488a…`，`map_id = plaza_p2_base_map_v1` |
| `overlays/001.json` | P4 成片 001 的四角，带 `corners_gps`（四角经纬度，`tools/p2_stitch/georeference.py` 由底图的地理配准算出） |
| `001.mp4` | P4 的 `corrected.mp4`（1920×1274，10.01 s，无 B 帧）。放顶层：`/p5/static/` 和 P5 一样只认单段路径 |

底图换了（P2 重新出图、换了 `map_id`）就要重算四角：`python3 tools/p2_stitch/recompute_corners.py --map-dir <新底图目录> …`，见 `tools/p2_stitch/README.md`。

## 网址参数

| 参数 | 作用 |
|---|---|
| `?source=webrtc\|file\|canvas` | 视频来源。`--api` 模式默认 `webrtc`；`--mock --real` 默认 `file`；`--mock` 默认 `canvas`（合成画面） |
| `?video=/data/local/xxx.mp4` | 配合 `source=file`，用本地视频文件代替 P5 的流 |
| `?autoplay=0` | 连接就绪后不自动播放 |
| `?api=http://10.64.1.200:8080` | 不经开发服务器转发，直接连 P5 |
| `?clip=001` | 片段编号 |
| `?tiles=160` | 最多缓存多少块底图瓦片 |

## 和任务书的对应

| 任务书要求 | 在哪里 |
|---|---|
| 先加载完整 JPG，读取成片四角和播放地址 | `src/main.js`、`src/api.js`（`GET /api/map`、`GET /api/overlay/<片段>`） |
| WebRTC 视频作为 WebGL 纹理，按四个对应点做透视映射 | `src/video_source.js`（WHEP 连接）、`src/renderer.js`（纹理 + 透视映射）、`src/math.js`（单应矩阵） |
| 底图和视频层共用缩放与平移参数 | `src/view.js`，画布和 SVG 叠加层都只认它 |
| 可开关边框和坐标标签，标注「录像回放」 | `src/overlay.js`、`src/ui.js`；接口给了 `corners_gps` 时每个角的标签下多一行经纬度 |
| 先让播放器准备就绪再发正片；每次重播从片头开始 | `src/player.js`（按 P5 README「播放时序」写的状态机） |
| 结束、断流或版本不符时撤去视频层，保留 JPG 并提示原因 | `src/player.js`，错误码：`map_version_mismatch`、`invalid_corners`、`stream_disconnected`、`poll_failed` |
| 接口保留浮点坐标，只在显示时取舍小数位 | `src/overlay.js` 的 `formatCoord` |
| 四角按 A、B、C、D 排列，坐标以最终 JPG 左上角为原点、单位原图像素 | 全程不转换，直接用 `corners_px` |

「任务与交接检查」里 P6 的四行（原型、真实 JPG 调通、真实片段首尾/断流/重连、联调与录屏）逐条的截图和核对数值可以用 `npm run evidence` 生成（见「验收证据和录屏怎么生成的」）。

## 目录

```
index.html / styles.css      页面
src/math.js                  单应矩阵、四角校验、经纬度规范化（纯函数）
src/view.js                  缩放平移（纯函数）
src/player.js                播放状态机，对接 P5 的接口和时序（纯逻辑，可测）
src/api.js                   P5 接口客户端
src/config.js                运行配置（/config.json + 网址参数）
src/tiles.js                 底图瓦片金字塔
src/renderer.js              WebGL 渲染：瓦片 + 视频透视映射
src/video_source.js          三种视频源：WebRTC / 本地文件 / 合成画面
src/overlay.js               SVG 四角边框和标签
src/input.js  src/ui.js      鼠标触摸键盘、按钮和状态栏
src/main.js                  串起来
server/main.mjs              开发服务器：静态文件 + /p5 转发或 mock；--real 用 data/local 的真实素材
server/mock_p5.mjs           P5 接口模拟（形状、状态流转、错误码照 service.py；可模拟三种异常）
server/sample_map.mjs        生成合成样例底图
server/static.mjs            静态文件服务，支持 Range
data/samples/                合成样例的元数据（和 P5 的 map.json、overlays/001.json 一致）
data/local/                  真实素材：P2 的底图、P4 的四角和成片（进仓库）
test/                        node --test，59 项
tools/check_materials.mjs    交接素材预检：P2 的底图、P4 的成片和四角到手后先跑它
tools/cdp.mjs                headless Chrome 的 DevTools 协议封装：打开页面、执行脚本、模拟鼠标键盘、截图
tools/headless_shot.mjs      冒烟测试：打开页面做一两个动作然后截图
tools/capture_evidence.mjs   验收证据采集（任务书验收表「局部贴合 / 播放与重播 / 异常处理」），产出 recordings/evidence/（不进仓库）
tools/compose_lib.mjs        证据采集用的像素比对 / 相关系数 / 拼图函数（注入到 headless 页面里跑）
tools/record_demo.mjs        录制演示网页的操作过程，产出 P6_delivery/P6_演示录屏.mp4
tools/p2_stitch/             底图工具（Python，见其 README）：georeference.py 算四角经纬度，recompute_corners.py 换底图后重算四角，stitch.py 多图拼接
P6_delivery/                 交付包：使用说明、演示录屏、截图
```

## 实现要点

**大底图**。样例底图 10000×8000 超过很多显卡的纹理上限（8192），所以不整张上传：先把底图逐级减半得到一组缩略图，显示时按当前缩放比例选一级，只把窗口里看得见的 512×512 瓦片切下来上传，带 LRU 缓存；瓦片之间留 8 像素重叠带，避免接缝。真实底图 5501×4469，同一套代码直接用。

**透视映射**。求单应矩阵 H 把画面上的 (u, v, 1) 映射到画布像素的齐次坐标 (x·w, y·w, w)，顶点着色器把它写成裁剪坐标 `(x·2/W − w, w − y·2/H, 0, w)`，显卡做透视除法时中间像素就自动按透视校正插值。两个三角形即可，不需要细分。注意裁剪坐标里常数项要乘 w——少了它，整图视野下四个角会偏 10–20 px（验收证据 A10 就是查这个的：合成画面覆盖区域的四角和接口四角偏差 ≤ 0.5 px）。

**播放时序**。严格按 P5 README：建 WHEP 连接 → 等到真正收到画面 → `POST /play`（服务端没就绪会 409，网页会等 0.5 秒重试）→ `playing` 才显示视频层 → 每 250 ms 轮询 `/status` → `ended/stopped/error` 撤层 → 重播用 `/replay`。

**异常处理**。底图版本不符（409 或网页自己比对 `map_id`）、四角不构成凸四边形或为空（定位无效）、WebRTC 断开、和服务失去联系，都会停止覆盖、恢复 JPG 并在页面顶部说明原因，出「重试」按钮。mock 模式右上角有「模拟异常」下拉框，可以直接演示任务书验收项「异常处理」。

## 验收证据和录屏怎么生成的

两个脚本都只依赖 Node 20+ 和一个 Chrome（服务器上没有图形界面，用 `chrome-headless-shell` + SwiftShader 软件渲染；录屏还要 `ffmpeg`）：

```bash
# 先把被测页面开好（下面以转发真实 P5 的 5175 和 mock-real 的 5173 为例）
node server/main.mjs --api http://10.64.1.200:8080 --port 5175 &
npm run mock:real &

export CHROME_BIN=/path/to/chrome-headless-shell
export LD_LIBRARY_PATH=/path/to/chrome-libs     # Chrome 依赖的共享库（服务器上没有系统级安装时）
export FONTCONFIG_FILE=/path/to/fonts.conf      # 带中文字体的 fontconfig，否则截图里的中文是方块
export FFMPEG=/path/to/ffmpeg

npm run evidence            # A 局部贴合 / B 播放与重播 / C 异常处理 / D 坐标标签 → recordings/evidence/
npm run evidence -- --p5ctl /path/to/run_p5.sh  # 多做一项「断流 → 重连」（启停 P5 服务的脚本）
npm run record              # 演示录屏 → P6_delivery/P6_演示录屏.mp4（约 30 秒，1440×900）
```

`capture_evidence.mjs` 的每一项都带自动核对：像素级比对（区域外是否原样、结束后是否恢复）、内部地标位移（归一化互相关搜 ±10 px）、覆盖区域几何（合成画面的四角和接口四角的偏差）、首末帧（和成片逐帧比均方根差）……结果写在 `recordings/evidence/manifest.json` 和 `index.md`，有未通过的项脚本以非 0 退出。

## 交接清单：P2 / P4 把结果发来之后怎么做

完整流程按任务书的分工：P2 的底图、P4 的成片都交给 **P5 发布**，P6 的网页只读 P5 的接口。所以拿到东西后是三步，网页代码一行都不用改。

**向谁要什么**

| 组 | 要的东西 | 说明 |
|---|---|---|
| P2 | `plaza.jpg`、`map.json`（`map_id`、`url`、`width`、`height`） | 底图重新裁剪或缩放后 `map_id` 必须换新，P4 要重算四角 |
| P4 | `corrected.mp4`、成片的宽高和时长、四角（**最终底图的像素坐标**，A 左上、B 右上、C 右下、D 左下，带对应的 `map_id`） | 四角是成片的，不是原始视频帧的 |
| P5 | 服务地址（默认 `http://10.64.1.200:8080`），浏览器能到 8889/TCP 和 8189/UDP | 她按 P5 README「换成真实素材」发布 |

**第 1 步：预检**：`npm run check`（或 `node tools/check_materials.mjs <他们发来的目录>`）。查的是：`map.json` 登记的尺寸和底图实际尺寸一致；`overlays/*.json` 的 `map_id` 和底图一致；四角是凸四边形且在底图范围内；成片存在，宽高和登记的一致；有 ffprobe 时顺便看成片能不能直接给 WebRTC 用；`corners_gps` 格式对不对。不通过就先找对应的人，别往下走。

**第 2 步：交给 P5 发布**。方影在就发给她。她不在可以自己跑：机器上要有 `ffmpeg` 和 `mediamtx`，拉下她的 `p5-video-service`，把底图、`map.json` 放进 `data/`，P4 的成片用 `prepare_clip.py` 处理后填 `data/overlays/001.json`，再启动 `mediamtx` 和 `service.py`。想在标签上显示四角经纬度，她的 `service.py` 要把 `overlays/*.json` 里的 `corners_gps` 多转一个字段出来（两行；mock 模式自带）。

**第 3 步：网页接上**：`npm start`，打开 `http://<服务器>:5173/`。底图地址、四角、播放地址全部从 P5 的接口读。

**只有 P2、P4 的文件，P5 还没发布**（想先看效果）：按下面的名字放进 `data/local/`，然后 `npm run mock:real`，页面用本地文件代替流：

```
data/local/map.json             P2 的 map.json（url 写文件名）
data/local/plaza.jpg            P2 的底图
data/local/001.mp4              P4 的成片（放顶层：/p5/static/ 和 P5 一样只认单段路径）
data/local/overlays/001.json    P4 的四角 + 成片的 width / height / duration，map_id 和 map.json 一致；
                                可选 corners_gps：四个 [纬度, 经度]（WGS-84），有的话标签下多显示一行经纬度
```

**底图和四角对不上**（拿到的四角是另一张底图上的）：不能直接套，用 `tools/p2_stitch/recompute_corners.py` 在当前底图上重算，一条命令见 `tools/p2_stitch/README.md`。

## 测试

```bash
npm test     # 59 项：单应矩阵、四角校验、经纬度规范化与显示、视图变换、瓦片金字塔、播放状态机、开发服务器、交接预检
npm run check  # 预检 data/local 的真实素材
```

着色器和 WebGL 的部分 Node 里测不了，由 `npm run evidence` 的端到端核对覆盖（结果在 `recordings/evidence/index.md`）。要单看一张截图：`CHROME_BIN=… node tools/headless_shot.mjs --url http://127.0.0.1:5173/ --out /tmp/shot.png`。

## 已知限制 / 下一步

1. **四角经纬度是估出来的**：35 张原片的 XMP GPS 拟合的相似变换，相对精度 ±0.5 m，绝对 ±1–2 m（无人机 GPS），只是给看的人一个位置感，不是测量值。
2. **P5 服务有一个重播竞态**（方影的 `service.py`）：`replay` 时旧 FFmpeg 的监视线程可能在新播放开始后把状态改成 `error`。证据采集里每次重播后都核对状态，这次没碰到；P5 那边把 `_watch` 里的 `self.proc is proc` 加上判断就好。
3. 录屏是 headless 软件渲染录的，约 9 帧/秒；真机浏览器里是流畅的。
