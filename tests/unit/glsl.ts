/**
 * Runs plain-float GLSL functions of a shader's own source in JavaScript, so a test can hold the shader's expression to
 * the JavaScript model it mirrors (and to the behaviour the model is tested for) rather than pinning its text.
 *
 * Only functions whose arguments, locals and result are floats are taken (and float constants, named in consts); a
 * function that uses vectors, integers or out parameters is refused. GLSL's smoothstep, mix, clamp, min, max, pow, abs, exp,
 * fract, sqrt and inversesqrt are provided with their GLSL meaning.
 */
export function glslFunctions(src: string, names: string[], consts: string[] = []): Record<string, (...a: number[]) => number> {
  const parts: string[] = [];
  for (const c of consts) {
    const m = src.match(new RegExp(`const float ${c} = ([^;]+);`));
    if (!m) throw new Error(`no float constant ${c} in the shader`);
    parts.push(`const ${c} = ${m[1]};`);
  }
  for (const n of names) {
    const start = src.indexOf(`float ${n}(`);
    if (start < 0) throw new Error(`no float function ${n} in the shader`);
    let depth = 0;
    let end = -1;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) { end = i; break; }
    }
    let text = src.slice(start, end + 1);
    if (/\b(vec[234]|ivec[234]|int|bool|out|inout)\b/.test(text)) throw new Error(`${n} is not plain float GLSL`);
    text = text.replace(/^float (\w+)\(([^)]*)\)/, (_, name: string, args: string) =>
      `function ${name}(${args.split(',').map((a) => a.trim().replace(/^float /, '')).filter(Boolean).join(', ')})`);
    text = text.replace(/\bfloat (\w+) =/g, 'let $1 =');
    parts.push(text);
  }
  const helpers = [
    'const smoothstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };',
    'const mix = (a, b, t) => a + (b - a) * t;',
    'const clamp = (x, a, b) => Math.min(b, Math.max(a, x));',
    'const min = Math.min, max = Math.max, pow = Math.pow, abs = Math.abs, exp = Math.exp;',
    'const fract = (x) => x - Math.floor(x), sqrt = Math.sqrt, inversesqrt = (x) => 1 / Math.sqrt(x);',
  ].join('\n');
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(`${helpers}\n${parts.join('\n')}\nreturn { ${names.join(', ')} };`)() as Record<string, (...a: number[]) => number>;
}
