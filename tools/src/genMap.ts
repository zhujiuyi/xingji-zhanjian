/**
 * 星图生成命令行（M1 计划任务 2；工程决定 4）：
 *   npm run gen:map -- --seed N [--attempts M]
 * 从种子 N（默认 params.yaml 里的 seed）起逐个试，找到第一个通过 6.3 校验的星图，
 * 写出 config/starMap/universe.json 并把种子回写进 params.yaml。
 * universe.json 生成后就是权威数据：重新生成会让数据库里按编号引用的旧存档失效。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchSeed } from './mapgen/generate';
import { loadMapGenParams } from './mapgen/params';
import { describeStarMap } from './mapgen/stats';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const dir = join(root, 'config/starMap');

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const params = loadMapGenParams(dir);
const start = Number(arg('seed') ?? params.seed);
const attempts = Number(arg('attempts') ?? params.maxAttempts);
if (!Number.isInteger(start) || !Number.isInteger(attempts) || attempts < 1) {
  console.error('用法：npm run gen:map -- --seed <整数> [--attempts <次数>]');
  process.exit(1);
}

console.log(`从种子 ${start} 起最多试 ${attempts} 个……`);
const result = searchSeed(params, start, attempts, (seed, errors) => {
  if (errors.length) console.log(`  种子 ${seed}：未通过 ${errors.length} 项，如：${errors[0]}`);
});

if (!result.map) {
  console.error(`${attempts} 个种子都没通过 6.3 校验。`);
  if (result.closest) {
    console.error(`最接近的种子 ${result.closest.seed}，未通过项：`);
    for (const e of result.closest.errors) console.error(`  - ${e}`);
  }
  process.exit(1);
}

writeFileSync(join(dir, 'universe.json'), JSON.stringify(result.map, null, 1) + '\n');
const paramsFile = join(dir, 'params.yaml');
writeFileSync(paramsFile, readFileSync(paramsFile, 'utf8').replace(/^seed: *-?\d+/m, `seed: ${result.seed}`));
console.log(`种子 ${result.seed} 通过（试了 ${result.tried} 个），已写出 config/starMap/universe.json，版本 ${result.map.version}`);
console.log(describeStarMap(result.map, params));
