import { matchesFieldType } from './contracts.js';
import type { Data, Field, FieldType, Json } from './types.js';

type Context = { round: number; output: Data };
type Expression = { type: FieldType; read: (context: Context) => Json };
const precedence = new Map([['||', 1], ['&&', 2], ['==', 3], ['!=', 3], ['>', 4], ['>=', 4], ['<', 4], ['<=', 4]]);

export function compileCondition(source: string, fields: Field[]): (context: Context) => boolean {
  const pattern = /\s+|"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?|[\p{ID_Start}_]\p{ID_Continue}*|&&|\|\||==|!=|>=|<=|[><!(),.]/gyu;
  const tokens: string[] = [];
  if (source.length > 1600) throw Error('表达式最长 1600 个字符');
  while (pattern.lastIndex < source.length) {
    const position = pattern.lastIndex, match = pattern.exec(source);
    if (!match) throw Error('第 ' + (position + 1) + ' 个字符无法识别');
    if (match[0].trim()) tokens.push(match[0]);
  }
  if (tokens.length > 320) throw Error('表达式过长');
  let cursor = 0;
  function take(token: string): boolean {
    if (tokens[cursor] !== token) return false;
    cursor++;
    return true;
  }
  function expect(token: string): void {
    if (!take(token)) throw Error('此处需要 ' + token);
  }
  function requireType(node: Expression, ...types: FieldType[]): void {
    if (!types.includes(node.type)) throw Error('此处需要 ' + types.join(' / ') + '，实际为 ' + node.type);
  }
  const constant = (type: FieldType, value: Json): Expression => ({ type, read: () => value });
  function atom(): Expression {
    if (take('!')) {
      const operand = atom();
      requireType(operand, 'boolean');
      return { type: 'boolean', read: context => !operand.read(context) };
    }
    if (take('(')) {
      const inside = parse(0);
      expect(')');
      return inside;
    }
    const name = tokens[cursor++];
    if (!name) throw Error('请补全表达式');
    if (name === 'true' || name === 'false') return constant('boolean', name === 'true');
    if (name.startsWith('"')) return constant('string', JSON.parse(name));
    if (/^-?\d/.test(name)) {
      const number = Number(name);
      if (!Number.isFinite(number)) throw Error('数字超出范围');
      return constant('number', number);
    }
    if (name === 'round') return { type: 'number', read: context => context.round };
    if (name === 'out') {
      expect('.');
      const key = tokens[cursor++], field = fields.find(field => field.name === key);
      if (!field) throw Error('上游没有输出字段 ' + (key || '（空）'));
      return { type: field.type, read: context => {
        const value = context.output[key];
        // The original expression evaluator accepted all JavaScript numbers.
        if (!Object.hasOwn(context.output, key) || !(field.type === 'number' ? typeof value === 'number' : matchesFieldType(field.type, value))) {
          throw Error('样例或输出缺少有效的 ' + key);
        }
        return value;
      } };
    }
    if (name === 'contains' || name === 'length') {
      expect('(');
      const left = parse(0);
      requireType(left, 'string', 'array');
      if (name === 'length') {
        expect(')');
        return { type: 'number', read: context => (left.read(context) as string | Json[]).length };
      }
      expect(',');
      const right = parse(0);
      expect(')');
      if (left.type === 'string') requireType(right, 'string');
      return { type: 'boolean', read: context => {
        const value = left.read(context), target = right.read(context);
        return typeof value === 'string' ? value.includes(target as string) : (value as Json[]).includes(target);
      } };
    }
    throw Error('未知名称 ' + name + '，字段请用 out.字段名');
  }
  function parse(minimum: number): Expression {
    let left = atom();
    for (;;) {
      const operator = tokens[cursor], priority = precedence.get(operator);
      if (priority === undefined || priority < minimum) return left;
      cursor++;
      const a = left, b = parse(priority + 1);
      if (operator === '&&' || operator === '||') {
        requireType(a, 'boolean');
        requireType(b, 'boolean');
        left = { type: 'boolean', read: context => operator === '&&'
          ? Boolean(a.read(context) && b.read(context)) : Boolean(a.read(context) || b.read(context)) };
        continue;
      }
      if (a.type !== b.type) throw Error('比较两侧的类型必须一致');
      if (operator === '==' || operator === '!=') requireType(a, 'string', 'number', 'boolean');
      else requireType(a, 'number');
      left = { type: 'boolean', read: context => {
        const x = a.read(context), y = b.read(context);
        switch (operator) {
          case '==': return x === y;
          case '!=': return x !== y;
          case '>': return (x as number) > (y as number);
          case '>=': return (x as number) >= (y as number);
          case '<': return (x as number) < (y as number);
          default: return (x as number) <= (y as number);
        }
      } };
    }
  }
  const tree = parse(0);
  if (cursor !== tokens.length) throw Error('多余的内容 ' + tokens[cursor]);
  requireType(tree, 'boolean');
  return context => Boolean(tree.read(context));
}
