// WebGL 渲染：先画底图瓦片，再把视频画面按四角做透视映射贴上去。
// 透视映射的原理：求一个 3×3 单应矩阵 H，把画面上的 (u, v, 1) 映射到画布像素 (x, y, w)；
// 顶点着色器直接输出 (x, y, w)，显卡做透视除法时，中间像素的纹理坐标就自动按透视校正插值。
import { homography } from './math.js';

const UNIT = [[0, 0], [1, 0], [1, 1], [0, 1]]; // 左上、右上、右下、左下

const TILE_VS = `
attribute vec2 a_pos;
uniform vec4 u_rect;      // x, y, w, h（画布物理像素）
uniform vec4 u_uv;        // u0, v0, du, dv
uniform vec2 u_viewport;
varying vec2 v_uv;
void main() {
  vec2 p = u_rect.xy + a_pos * u_rect.zw;
  gl_Position = vec4(p.x / u_viewport.x * 2.0 - 1.0, 1.0 - p.y / u_viewport.y * 2.0, 0.0, 1.0);
  v_uv = u_uv.xy + a_pos * u_uv.zw;
}`;

const VIDEO_VS = `
attribute vec2 a_uv;      // 画面四角：(0,0) 左上、(1,0) 右上、(1,1) 右下、(0,1) 左下
uniform mat3 u_H;         // 把 (u, v, 1) 映射到画布物理像素的齐次坐标 (x·w, y·w, w)
uniform vec2 u_viewport;
varying vec2 v_uv;
void main() {
  vec3 p = u_H * vec3(a_uv, 1.0);
  // 齐次坐标 → 裁剪坐标：屏幕坐标 x/w、y/w 换算到 -1..1 之后要再乘回 w，显卡做透视除法时才还原成 x/w、y/w。
  // 等价写法：(x/w)·2/W·w - w = p.x·2/W - p.z。少了这个 w，四角会按 (1 - 1/w) 的量偏移（整图视野下角 C 偏 20 px）。
  gl_Position = vec4(p.x / u_viewport.x * 2.0 - p.z, p.z - p.y / u_viewport.y * 2.0, 0.0, p.z);
  v_uv = a_uv;
}`;

const FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D u_tex;
varying vec2 v_uv;
void main() {
  gl_FragColor = texture2D(u_tex, v_uv);
}`;

function compile(gl, type, source) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(`着色器编译失败：${gl.getShaderInfoLog(sh)}`);
  return sh;
}

function createProgram(gl, vs, fs) {
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`着色器链接失败：${gl.getProgramInfoLog(program)}`);
  const uniforms = {};
  const n = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const { name } = gl.getActiveUniform(program, i);
    uniforms[name.replace(/\[0\]$/, '')] = gl.getUniformLocation(program, name);
  }
  return { program, uniforms };
}

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const attrs = { alpha: false, antialias: true, depth: false, stencil: false, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' };
    const gl = canvas.getContext('webgl2', attrs) || canvas.getContext('webgl', attrs) || canvas.getContext('experimental-webgl', attrs);
    if (!gl) throw new Error('浏览器不支持 WebGL，无法显示底图');
    this.gl = gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.tile = createProgram(gl, TILE_VS, FS);
    this.video = createProgram(gl, VIDEO_VS, FS);

    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), gl.STATIC_DRAW);
    this.indices = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);

    this.videoTexture = null;
    this.videoWidth = 0;
    this.videoHeight = 0;

    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0.1, 0.11, 0.13, 1);
  }

  /** 物理像素和 CSS 像素之比，封顶 3 免得 4K 屏上传太多瓦片。 */
  get dpr() {
    return Math.min(window.devicePixelRatio || 1, 3);
  }

  /** 让画布的物理尺寸跟上容器大小，返回 [宽, 高]。 */
  resize() {
    const dpr = this.dpr;
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    return [w, h];
  }

  /** 瓦片用：上传一张 512×512 的图并生成 mipmap（缩小的时候不发虚、不闪烁）。 */
  createTexture(source) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.generateMipmap(gl.TEXTURE_2D);
    this.setTexParams(tex, true);
    return tex;
  }

  deleteTexture(tex) {
    if (tex) this.gl.deleteTexture(tex);
  }

  setTexParams(tex, mipmap) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmap ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  }

  /** 把 <video> 当前帧传进显存，尺寸变了就重新分配。返回这一帧的尺寸，没画面返回 null。 */
  uploadVideo(video) {
    const gl = this.gl;
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) return null;
    if (!this.videoTexture) this.videoTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.videoTexture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    if (w !== this.videoWidth || h !== this.videoHeight) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      this.videoWidth = w;
      this.videoHeight = h;
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
    }
    this.setTexParams(this.videoTexture, false);
    return [w, h];
  }

  /** 两个着色器各自只用到一个顶点属性（a_pos 或 a_uv），绑同一个单位方块。 */
  bindQuad(target) {
    const gl = this.gl;
    const loc = Math.max(gl.getAttribLocation(target.program, 'a_pos'), gl.getAttribLocation(target.program, 'a_uv'));
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indices);
  }

  /**
   * 画一帧。
   * @param {object} frame
   * @param {TilePyramid} [frame.pyramid]
   * @param {View} frame.view
   * @param {{ texture: boolean, corners: Array<[number, number]> } | null} [frame.video] 有纹理和四角才画视频
   */
  draw({ pyramid, view, video }) {
    const gl = this.gl;
    const [W, H] = this.resize();
    const dpr = this.dpr;
    gl.viewport(0, 0, W, H);
    gl.clear(gl.COLOR_BUFFER_BIT);

    if (pyramid && view.mapWidth) {
      const k = pyramid.chooseLevel(view.scale, dpr);
      const tiles = pyramid.visibleTiles(k, view.visibleMapRect());
      pyramid.pruneQueue(new Set(tiles.map(([tx, ty]) => pyramid.key(k, tx, ty))));
      gl.useProgram(this.tile.program);
      this.bindQuad(this.tile);
      gl.uniform2f(this.tile.uniforms.u_viewport, W, H);
      gl.activeTexture(gl.TEXTURE0);
      const { u0, v0, u1, v1 } = pyramid.contentUv();
      for (const [tx, ty] of tiles) {
        const r = pyramid.tileRect(k, tx, ty);
        const [sx, sy] = view.toScreen(r.x, r.y);
        let tex = pyramid.getTexture(k, tx, ty);
        let uv = { u0, v0, du: u1 - u0, dv: v1 - v0 };
        if (!tex) {
          // 这块瓦片还没传完，先用已到位的上级瓦片顶着
          const anc = pyramid.findAncestor(k, tx, ty);
          if (!anc) continue;
          tex = anc.tex;
          uv = anc;
        }
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.uniform1i(this.tile.uniforms.u_tex, 0);
        gl.uniform4f(this.tile.uniforms.u_rect, sx * dpr, sy * dpr, r.w * view.scale * dpr, r.h * view.scale * dpr);
        gl.uniform4f(this.tile.uniforms.u_uv, uv.u0, uv.v0, uv.du, uv.dv);
        gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
      }
    }

    if (video && video.texture && video.corners) {
      // 四角：底图像素 → CSS 像素 → 物理像素
      const screen = video.corners.map(([x, y]) => {
        const [sx, sy] = view.toScreen(x, y);
        return [sx * dpr, sy * dpr];
      });
      const Hm = homography(UNIT, screen);
      if (!Hm) return;
      // math.js 里是行主序，GLSL 要列主序
      const colMajor = new Float32Array([Hm[0][0], Hm[1][0], Hm[2][0], Hm[0][1], Hm[1][1], Hm[2][1], Hm[0][2], Hm[1][2], Hm[2][2]]);
      gl.useProgram(this.video.program);
      this.bindQuad(this.video);
      gl.uniform2f(this.video.uniforms.u_viewport, W, H);
      gl.uniformMatrix3fv(this.video.uniforms.u_H, false, colMajor);
      gl.uniform1i(this.video.uniforms.u_tex, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTexture);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    }
  }
}
