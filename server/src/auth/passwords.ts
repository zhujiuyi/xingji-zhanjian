import { randomBytes } from 'node:crypto';
import { argon2id, argon2Verify } from 'hash-wasm';

/**
 * 密码哈希：argon2id（《系统流程补遗》第 2 章）。用 hash-wasm 的 WASM 实现，免编译。
 * 参数：内存 64 MiB、迭代 3、并行 1、输出 32 字节，存编码后的字符串（含盐和参数）。
 * 测试时可用环境变量 ARGON2_MEMORY_KIB 调小内存以加快速度。
 */
export async function hashPassword(pw: string): Promise<string> {
  return argon2id({
    password: pw,
    salt: randomBytes(16),
    parallelism: 1,
    iterations: 3,
    memorySize: Number(process.env.ARGON2_MEMORY_KIB ?? 65_536),
    hashLength: 32,
    outputType: 'encoded',
  });
}

export async function verifyPassword(hash: string, pw: string): Promise<boolean> {
  try {
    return await argon2Verify({ password: pw, hash });
  } catch {
    return false;
  }
}
