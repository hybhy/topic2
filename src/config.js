// 运行配置：默认值来自开发服务器的 /config.json，网址参数可以覆盖。
//   ?api=http://10.64.1.200:8080   直接连 P5 服务（默认走开发服务器的 /p5 转发）
//   ?clip=001                      片段编号
//   ?source=webrtc|file|canvas     视频从哪来：P5 的 WebRTC 流 / 本地视频文件（配 ?video=地址）/ 合成画面
//   ?autoplay=0                    连接就绪后不自动播放
//   ?tiles=160                     最多缓存多少块瓦片

export const DEFAULT_API = 'http://10.64.1.200:8080';

export async function loadConfig(fetcher = fetch) {
  const params = new URLSearchParams(location.search);
  let server = {};
  try {
    const r = await fetcher('config.json', { cache: 'no-store' });
    if (r.ok) server = await r.json();
  } catch {
    // 直接双击打开 index.html 时没有开发服务器，全部走默认值
  }
  const mock = String(server.mode || '').startsWith('mock');
  const source = params.get('source') || server.defaultSource || (mock ? 'canvas' : 'webrtc');
  return {
    apiBase: params.get('api') || server.apiBase || DEFAULT_API,
    p5Origin: params.get('api') ? '' : server.p5Origin || '',
    clipId: params.get('clip') || server.clipId || '001',
    source,
    videoUrl: params.get('video') || '',
    autoplay: params.get('autoplay') !== '0',
    mock,
    mode: server.mode || 'direct',
    fault: server.fault || 'none',
    faultOptions: server.faultOptions || [],
    maxTiles: Number(params.get('tiles')) || 160,
  };
}
