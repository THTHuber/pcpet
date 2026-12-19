#!/usr/bin/env node
// 小柯基站点 · 打包与部署脚本（在这个文件夹里运行）
//   node deploy.mjs          只打包：给 薄荷小狗.html 写入新的构建戳 → dist/index.html + dist/build.json
//   node deploy.mjs --cos    打包并上传到腾讯云 COS（配置写在 deploy.local.json，见 deploy.local.example.json）
//   node deploy.mjs --gh     打包到 docs/ 并提交、推送到 GitHub，由 GitHub Pages 自动发布
// 每次发版都会生成新的构建戳（build.json 和页面里的 APP_BUILD），
// 已经打开的页面据此知道有新版，并趁她没在看时自动刷新。
// 地址始终不变，她的记录就存在这个地址下——所以无论用哪个平台，地址定下来后都不要再改。
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, existsSync, cpSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const root = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const mode = args[0] || '';
const src = join(root, '薄荷小狗.html');
const dist = join(root, 'dist');
const NEEDLE = "const APP_BUILD = 'dev';";
const COS_SDK = 'cos-nodejs-sdk-v5';
// 桌面图标所需的站点级资源：只在发版时加到页面上，源文件保持单文件（本地打开时没有多余请求）
// 图标文件名带"corgi"：换脸时改了文件名，手机才不会继续用缓存里的旧图标
const MARKER = '<!--SITE_ASSETS-->';
const SITE_ASSETS = [
  '<link rel="manifest" href="manifest.json">',
  '<link rel="apple-touch-icon" href="icons/corgi-180.png">',
  '<link rel="icon" type="image/png" sizes="32x32" href="icons/corgi-favicon-32.png">',
].join('\n');

// 清空目录里的文件（保留目录本身：Windows 下目录正被别的进程占用时，删目录会报 EPERM，删里面的文件不会）
function clearDir(dir){
  for(const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
}

// 构建戳 = 时间 + 两位随机后缀（同一秒内发两版也能区分）
function stamp(){
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${randomBytes(1).toString('hex')}`;
}

// 打包：输出 index.html（带构建戳）和 build.json；附带清单与图标
function build(outDir, nojekyll){
  const build = stamp();
  let html = readFileSync(src, 'utf8');
  if(html.split(NEEDLE).length !== 2) throw new Error('薄荷小狗.html 里应当恰好有一行 ' + NEEDLE);
  if(html.split(MARKER).length !== 2) throw new Error('薄荷小狗.html 里应当恰好有一个 ' + MARKER);
  html = html.replace(NEEDLE, `const APP_BUILD = '${build}';`).replace(MARKER, SITE_ASSETS);
  mkdirSync(outDir, { recursive: true });
  clearDir(outDir);
  writeFileSync(join(outDir, 'index.html'), html);
  writeFileSync(join(outDir, 'build.json'), JSON.stringify({ build }) + '\n');
  cpSync(join(root, 'manifest.json'), join(outDir, 'manifest.json'));
  cpSync(join(root, 'icons'), join(outDir, 'icons'), { recursive: true, filter: s => statSync(s).isDirectory() || s.endsWith('.png') }); // 只带 PNG
  if(nojekyll) writeFileSync(join(outDir, '.nojekyll'), ''); // GitHub Pages：按原样发布，不要经 Jekyll 处理
  console.log('已打包，构建戳：' + build + ' → ' + outDir);
  return build;
}

function localConfig(){
  const file = join(root, 'deploy.local.json');
  if(!existsSync(file)) throw new Error('缺少 deploy.local.json：请复制 deploy.local.example.json，改名后填写');
  return JSON.parse(readFileSync(file, 'utf8'));
}

// 腾讯云 COS：先传页面、最后传版本号，她那边不会出现"看到新版本号、却拉到旧页面"
async function deployCos(){
  const cfg = (localConfig().cos) || {};
  for(const k of ['SecretId', 'SecretKey', 'Bucket', 'Region']) if(!cfg[k]) throw new Error('deploy.local.json 里 cos.' + k + ' 没填');
  const mod = await import(COS_SDK).catch(() => { throw new Error('还没安装腾讯云 SDK：请先运行  npm install ' + COS_SDK); });
  const COS = mod.default || mod.COS;
  const cos = new COS({ SecretId: cfg.SecretId, SecretKey: cfg.SecretKey });
  const put = (Key, file, ContentType) => new Promise((resolve, reject) => cos.putObject({
    Bucket: cfg.Bucket, Region: cfg.Region, Key,
    Body: readFileSync(file), ContentType, ACL: 'public-read', CacheControl: 'no-cache',
  }, (err, data) => err ? reject(new Error(err.message || String(err))) : resolve(data)));
  await put('manifest.json', join(dist, 'manifest.json'), 'application/manifest+json; charset=utf-8');
  for(const name of readdirSync(join(dist, 'icons'))){
    if(name.endsWith('.png')) await put('icons/' + name, join(dist, 'icons', name), 'image/png');
  }
  await put('index.html', join(dist, 'index.html'), 'text/html; charset=utf-8');
  await put('build.json', join(dist, 'build.json'), 'application/json; charset=utf-8');
  console.log('已上传到腾讯云 COS');
  console.log('网站地址：https://' + cfg.Bucket + '.cos-website.' + cfg.Region + '.myqcloud.com/');
}

// GitHub Pages：docs/ 目录即网站内容，推送后自动发布
function git(...a){
  const r = spawnSync('git', a, { cwd: root, stdio: 'inherit' });
  if(r.status !== 0) throw new Error('git ' + a[0] + ' 失败');
}
function deployGh(build){
  const st = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, encoding: 'utf8' });
  if(st.status !== 0) throw new Error('这个文件夹还不是 git 仓库：首次使用 GitHub Pages 需要先初始化（git init -b main）并关联远程仓库');
  const remote = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' });
  if(remote.status !== 0) throw new Error('还没有关联远程仓库：请先运行  git remote add origin <GitHub 仓库地址>');
  const branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  // 仓库里放：发布目录、礼物源文件和发版所需的东西；两份 md 文档是私人备忘，不进公开仓库
  git('add', '--', 'docs', '薄荷小狗.html', 'deploy.mjs', 'manifest.json', 'icons', '.gitignore');
  git('commit', '-m', 'release ' + build);
  git('push', '-u', 'origin', branch); // -u：首次推送到空仓库时顺带建立上游分支
  console.log('已推送到 GitHub，Pages 通常在 1 分钟内生效');
}

try{
  if(mode === '') build(dist);
  else if(mode === '--gh') deployGh(build(join(root, 'docs'), true));
  else if(mode === '--cos'){ build(dist); await deployCos(); }
  else{
    console.log('用法：node deploy.mjs [--cos | --gh]');
    process.exit(1);
  }
}catch(e){
  console.error('发布失败：' + e.message);
  process.exit(1);
}
