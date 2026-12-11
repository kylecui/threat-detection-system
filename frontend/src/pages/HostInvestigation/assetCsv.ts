import type { HostNote } from '@/services/hosts';

export function parseAssetCsv(source: string): HostNote[] {
  const input = source.replace(/^\uFEFF/, '');
  if (input.length > 256_000) throw new Error('CSV 文件过大');
  const table: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let endedQuote = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char !== '"') field += char;
      else if (input[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = false;
        endedQuote = true;
      }
    } else if (char === ',' || char === '\n' || char === '\r') {
      row.push(field);
      field = '';
      endedQuote = false;
      if (char !== ',') {
        if (char === '\r' && input[index + 1] === '\n') index += 1;
        if (row.some(value => value.trim())) table.push(row);
        row = [];
      }
    } else if (char === '"' && !field && !endedQuote) {
      quoted = true;
    } else if (endedQuote || char === '"') {
      throw new Error('CSV 引号格式有误');
    } else {
      field += char;
    }
  }
  if (quoted) throw new Error('CSV 引号未闭合');
  row.push(field);
  if (row.some(value => value.trim())) table.push(row);
  const header = table.shift()?.map(value => value.trim().toLowerCase()).join(',');
  if (header !== 'kind,value,name,tag,owner' || table.length === 0 || table.length > 500) {
    throw new Error('CSV 需包含 kind,value,name,tag,owner 和 1–500 行记录');
  }
  return table.map((values, index) => {
    const [kind, value, name, tag, owner] = values.map(item => item.trim());
    if (values.length !== 5 || (kind !== 'MAC' && kind !== 'IP') || !value || !name) {
      throw new Error('CSV 第 ' + (index + 2) + ' 行需要有效的身份类型、地址和名称');
    }
    return { kind, value, name, tag, owner };
  });
}

