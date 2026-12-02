import { describe, expect, it } from 'vitest';
import { upperTypeName } from '../typeName';
import { hasSeedControlSlot } from '../widgetSlots';

describe('upperTypeName', () => {
  it('names a type in upper case and gives a combo\'s option list no name', () => {
    expect(upperTypeName('int')).toBe('INT');
    expect(upperTypeName(['a', 'b'])).toBe('');
  });

  it('never joins a combo\'s options to compare them with a type name', () => {
    const options = Array.from({ length: 3 }, (_, i) => `m${i}`);
    const join = Array.prototype.join;
    let joined = 0;
    Array.prototype.join = function (this: unknown[], ...args: [string?]) { joined += 1; return join.apply(this, args); };
    try {
      hasSeedControlSlot({ widgets_values: [1, 'fixed'] } as never, 'seed', options, {}, 1);
    } finally {
      Array.prototype.join = join;
    }
    expect(joined).toBe(0);
    // An option list holding one entry that reads "INT" is still a combo.
    expect(hasSeedControlSlot({ widgets_values: ['INT', 'fixed'] } as never, 'seed', ['INT'], {}, 1)).toBe(false);
  });
});
