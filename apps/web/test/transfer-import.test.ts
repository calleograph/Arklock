import { describe, expect, it } from 'vitest';
import { importBitwardenJson, importCsv } from '../src/services/transfer';

describe('импорт без потерь', () => {
  it('пароль, защищённый от формул при выгрузке, возвращается как был', () => {
    const r = importCsv([['a', "'-pa ss "]], ['title', 'password'], false);
    expect(r.items[0]!.data.password).toBe('-pa ss ');
  });
  it('карта и лишние адреса не пропадают', () => {
    const r = importBitwardenJson(
      JSON.stringify({
        items: [
          { type: 3, name: 'card', card: { number: '4000', code: '1' } },
          {
            type: 1,
            name: 'site',
            login: { uris: [{ uri: 'a.test' }, { uri: 'b.test' }], totp: '!!!' },
          },
        ],
      }),
    );
    expect(r.items[0]!.data.fields).toContainEqual({ name: 'number', value: '4000', secret: true });
    expect(r.items[1]!.data.fields[0]!.value).toBe('b.test');
    expect(r.errors).toHaveLength(1);
  });
});
