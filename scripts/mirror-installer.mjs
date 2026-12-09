import assert from 'node:assert/strict';
import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const repo = 'shaowenjun84-commits/genesis-workbench-releases';
const bucket = 'genesis-tauri-pilot-u1x9c82d';
const prefix = 'workbench-releases/';
const base = 'https://' + bucket + '.cdn.7caiyun.com/' + prefix;
const schema = 'genesis/windows-x64/v1';
const key = createPublicKey({ key: Buffer.from('MCowBQYDK2VwAyEA7u9HirsF0t6wH3YyipgVraPo42NJf6B9BoQSXqFowns=', 'base64'), type: 'spki', format: 'der' });
const cli = (tool, args) => execFileSync(tool, args, { encoding: 'utf8', stdio: ['ignore','pipe','pipe'], windowsHide: true });

export function releaseRecord(release, version) {
  assert.match(version, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/);
  assert.equal(release.tag_name, 'v' + version);
  assert.ok(!release.draft && Number.isFinite(Date.parse(release.published_at)));
  const name = 'Genesis-Workbench-' + version + '-windows-x64-setup.exe';
  const { id, size, digest, state, url } = release.assets.find(a => a.name === name) ?? {};
  assert.equal(state, 'uploaded');
  assert.ok(Number.isSafeInteger(size) && size > 0 && size <= 1024 ** 3);
  assert.ok(Number.isSafeInteger(id) && id > 0);
  assert.equal(url, 'https://api.github.com/repos/' + repo + '/releases/assets/' + id);
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  return { tag_name: release.tag_name, prerelease: release.prerelease, published_at: release.published_at,
    body: String(release.body || '').slice(0, 4000), assets: [{ id, name, size, digest, state, url }] };
}

export function makeIndex(previous, record, signingKey) {
  let releases = [];
  if (previous) {
    const bytes = Buffer.from(previous.payload, 'base64');
    assert.ok(verify(null, bytes, key, Buffer.from(previous.signature, 'base64')), 'Invalid previous feed signature');
    const feed = JSON.parse(bytes); assert.equal(feed.schema, schema); releases = feed.releases;
    const old = releases.find(r => r.tag_name === record.tag_name);
    if (old) assert.equal(old.assets[0].digest, record.assets[0].digest, 'Installer at this version has changed');
  }
  releases = [record, ...releases.filter(r => r.tag_name !== record.tag_name)].sort((a,b) => Date.parse(b.published_at)-Date.parse(a.published_at));
  // Keep the current stable channel even after a long series of prereleases.
  const retained = releases.slice(0, 50);
  const stable = releases.find(r => !r.prerelease && !r.tag_name.includes('-'));
  if (stable && !retained.includes(stable)) retained.push(stable);
  const payload = Buffer.from(JSON.stringify({ schema, releases: retained }));
  const signature = sign(null, payload, signingKey);
  assert.ok(verify(null, payload, key, signature), 'Signing key does not match the desktop application');
  return { payload: payload.toString('base64'), signature: signature.toString('base64') };
}

async function checkFile(file, asset) {
  const hash = createHash('sha256'); let n = 0;
  for await (const chunk of createReadStream(file)) { n += chunk.length; assert.ok(n <= asset.size); hash.update(chunk); }
  assert.equal(n, asset.size);
  assert.equal('sha256:' + hash.digest('hex'), asset.digest);
}

function upload(file, name, type, cache) {
  cli('aws', ['--endpoint-url','https://s3.7caiyun.com','s3','cp',file,'s3://' + bucket + '/' + prefix + name,
    '--only-show-errors','--content-type',type,'--cache-control',cache]);
}
async function getPublic(name) {
  return fetch(base + encodeURIComponent(name) + '?verify=' + Date.now(), { redirect:'error', signal:AbortSignal.timeout(240000) });
}
async function run(version) {
  assert.match(version, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/);
  const release = JSON.parse(cli('gh',['api','repos/' + repo + '/releases/tags/v' + version]));
  const record = releaseRecord(release, version), asset = record.assets[0];
  const directory = await mkdtemp(path.join(tmpdir(), 'workbench-mirror-'));
  try {
    const installer = path.join(directory,asset.name), index = path.join(directory,'index.json');
    // Read the current index from the origin, outside the CDN cache, before replacing it.
    let previous;
    try {
      cli('aws',['--endpoint-url','https://s3.7caiyun.com','s3api','get-object','--bucket',bucket,'--key',prefix+'index.json',index]);
      previous = JSON.parse(await readFile(index,'utf8'));
    } catch (error) {
      if (!/\(NoSuchKey\)/.test(String(error.stderr || ''))) throw error;
    }
    const signed = makeIndex(previous, record, process.env.FEED_SIGNING_KEY);
    let publicCopy = await getPublic(asset.name);
    if (publicCopy.status === 404) {
      await publicCopy.body?.cancel();
      cli('gh',['release','download','v'+version,'--repo',repo,'--pattern',asset.name,'--dir',directory]);
      await checkFile(installer,asset);
      upload(installer,asset.name,'application/octet-stream','public, max-age=31536000, immutable');
      publicCopy = await getPublic(asset.name);
    }
    assert.equal(publicCopy.status,200,'Public installer is unavailable');
    await pipeline(Readable.fromWeb(publicCopy.body),createWriteStream(installer + '.remote'));
    await checkFile(installer + '.remote',asset);
    await writeFile(index,JSON.stringify(signed));
    if (previous?.signature !== signed.signature) upload(index,'index.json','application/json','no-cache, max-age=0');
    const feed = await getPublic('index.json');
    assert.equal(feed.status,200);
    assert.deepEqual(await feed.json(),signed,'Public index has not propagated yet; retry the mirror job');
    console.log('Verified GitHub and Qicaiyun installer:',version,asset.size,asset.digest);
  } finally { await rm(directory,{recursive:true,force:true}); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run(process.env.VERSION).catch(error=>{
  // Do not print AWS or GitHub command arguments, signed URLs, or credentials.
  console.error(error.code === 'ERR_ASSERTION' ? error.message : 'Mirror failed: ' + (error.code || error.name)); process.exitCode=1;
});
