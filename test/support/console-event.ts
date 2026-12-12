export function parseConsoleEvent(line: string): Record<string, unknown> {
  expect(line).toMatch(/^level=(INFO|WARN|ERROR) /);
  expect(line).not.toMatch(/[{}\r\n]/);
  const fields: Record<string, unknown> = {};
  for (const [, key, value] of line.matchAll(/(\w+)=("[^"]*"|\S+)/g)) {
    if (value === 'true' || value === 'false') fields[key] = value === 'true';
    else if (/^\d+$/.test(value)) fields[key] = Number(value);
    else fields[key] = value.replace(/^"|"$/g, '');
  }
  return fields;
}
