/** Empty lets the CLI select its configured default. */
export function validModelId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 200 &&
    !value.startsWith('-') && !/[^A-Za-z0-9._:/@-]/.test(value);
}
