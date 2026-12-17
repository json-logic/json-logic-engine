// @ts-check
'use strict'

/**
 * Copies the methods into the object that an engine looks operators up in.
 *
 * It has no prototype. A plain object would answer to every name that objects inherit (`constructor`, `toString`,
 * `__proto__`, ...), and to any name that something adds to `Object.prototype` later, which would make them look like operators.
 *
 * It is made by copying into a plain object and then removing the prototype, and not with `Object.create(null)`:
 * that gives an object that is kept in a slow, dictionary form, which is several times slower to look up methods in.
 * @param {{ [name: string]: any }} methods
 * @returns {{ [name: string]: any }}
 */
export function createMethodTable (methods) {
  return Object.setPrototypeOf({ ...methods }, null)
}
