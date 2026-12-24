import { describe, it, expect, vi } from 'vitest';
import {
  Emitter,
  clone,
  deepEqual,
  isDiff,
  createDeepProxy,
  toRawDeep,
  defineModel,
} from '../src/index.js';

describe('Emitter (zero-dependency typed event bus)', () => {
  it('supports multi-argument emit, on, off, once, and clear', () => {
    const bus = new Emitter<{ change: [string, number] }>();
    const fn1 = vi.fn();
    const fn2 = vi.fn();
    const onceFn = vi.fn();

    const off1 = bus.on('change', fn1);
    bus.on('change', fn2);
    bus.once('change', onceFn);

    bus.emit('change', 'a', 1);
    expect(fn1).toHaveBeenCalledWith('a', 1);
    expect(fn2).toHaveBeenCalledWith('a', 1);
    expect(onceFn).toHaveBeenCalledTimes(1);

    off1();
    bus.emit('change', 'b', 2);
    expect(fn1).toHaveBeenCalledTimes(1);
    expect(fn2).toHaveBeenCalledTimes(2);
    expect(onceFn).toHaveBeenCalledTimes(1);

    bus.clear();
    bus.emit('change', 'c', 3);
    expect(fn2).toHaveBeenCalledTimes(2);
  });

  it('does not skip listeners when a listener unsubscribes during emit', () => {
    const bus = new Emitter<{ ping: [] }>();
    const order: string[] = [];
    let offA: () => void = () => {};
    offA = bus.on('ping', () => {
      order.push('a');
      offA();
    });
    bus.on('ping', () => {
      order.push('b');
    });

    bus.emit('ping');
    expect(order).toEqual(['a', 'b']);
  });
});

describe('clone & deepEqual (P0-9 regressions)', () => {
  it('treats NaN as equal to NaN', () => {
    expect(deepEqual(NaN, NaN)).toBe(true);
    expect(isDiff(NaN, NaN)).toBe(false);
    expect(deepEqual({ x: NaN }, { x: NaN })).toBe(true);
  });

  it('handles circular references in clone and deepEqual without stack overflow', () => {
    const a: any = { name: 'node' };
    a.self = a;

    const cloned = clone(a);
    expect(cloned).not.toBe(a);
    expect(cloned.self).toBe(cloned);
    expect(deepEqual(a, cloned)).toBe(true);

    const b: any = { name: 'other' };
    b.self = b;
    expect(deepEqual(a, b)).toBe(false);
  });

  it('handles Date (including Invalid Date), RegExp, Map, and Set accurately', () => {
    const d1 = new Date('2026-01-01T00:00:00Z');
    const d2 = clone(d1);
    expect(d2).toBeInstanceOf(Date);
    expect(d2).not.toBe(d1);
    expect(deepEqual(d1, d2)).toBe(true);
    expect(deepEqual(new Date('invalid'), new Date('invalid'))).toBe(true);

    const r1 = /abc/gi;
    const r2 = clone(r1);
    expect(r2).toBeInstanceOf(RegExp);
    expect(deepEqual(r1, r2)).toBe(true);
    expect(deepEqual(/abc/g, /abc/i)).toBe(false);

    const m1 = new Map([['k', { v: 1 }]]);
    const m2 = clone(m1);
    expect(m2).toBeInstanceOf(Map);
    expect(deepEqual(m1, m2)).toBe(true);
    m2.set('k', { v: 2 });
    expect(deepEqual(m1, m2)).toBe(false);

    const s1 = new Set([1, 2]);
    const s2 = clone(s1);
    expect(s2).toBeInstanceOf(Set);
    expect(deepEqual(s1, s2)).toBe(true);
    s2.add(3);
    expect(deepEqual(s1, s2)).toBe(false);
  });

  it('preserves Blob/File references and does not misclassify distinct Blobs as equal', () => {
    const b1 = new Blob(['hello'], { type: 'text/plain' });
    const b2 = new Blob(['world'], { type: 'text/plain' });
    expect(clone(b1)).toBe(b1);
    expect(deepEqual(b1, b1)).toBe(true);
    expect(deepEqual(b1, b2)).toBe(false);
    expect(isDiff(b1, b2)).toBe(true);
  });
});

describe('createDeepProxy (P0-8 regressions)', () => {
  it('skips Date, RegExp, Blob, Map, Set, and StatusNode instances', () => {
    const Sub = defineModel({ x: 1 });
    const sub = new Sub();
    const date = new Date('2026-05-01T00:00:00Z');
    const blob = new Blob(['data']);
    const map = new Map([['a', 1]]);
    const onMutate = vi.fn();

    const arr = createDeepProxy<any[]>([date, blob, map, sub, { nested: 1 }], onMutate);

    // 内置对象方法调用不会抛出 Illegal invocation / this is not a Date object
    expect(arr[0].getTime()).toBe(date.getTime());
    expect(arr[1].size).toBe(4);
    expect(arr[2].get('a')).toBe(1);
    expect(arr[3]).toBe(sub);

    // 纯对象仍被深度代理
    arr[4].nested = 2;
    expect(onMutate).toHaveBeenCalledTimes(1);
  });

  it('ignores no-op NaN assignment and nonexistent deleteProperty', () => {
    const onMutate = vi.fn();
    const obj = createDeepProxy<Record<string, any>>({ n: NaN }, onMutate);

    obj.n = NaN;
    expect(onMutate).not.toHaveBeenCalled();

    delete obj.doesNotExist;
    expect(onMutate).not.toHaveBeenCalled();

    delete obj.n;
    expect(onMutate).toHaveBeenCalledTimes(1);
  });

  it('toRawDeep unwraps proxies and delegates to Model.toJSON()', () => {
    const Sub = defineModel({ title: 'hi' });
    const sub = new Sub();
    const proxy = createDeepProxy({ list: [{ a: 1 }], sub }, () => {});
    const raw = toRawDeep(proxy);
    expect(raw).toEqual({ list: [{ a: 1 }], sub: { title: 'hi' } });
  });
});
