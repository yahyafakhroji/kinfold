// What a native call returns for a pointer: Bun gives a number, or a bigint
// when the address does not fit one (CoreFoundation's tagged pointers).

import type { Pointer } from 'bun:ffi'

export type NativePointer = Pointer | bigint

export function isNull(pointer: NativePointer | number | null): pointer is null {
  return pointer === null || pointer === 0 || pointer === 0n
}
