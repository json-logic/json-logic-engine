// @ts-check
'use strict'

const hasOwn = Object.prototype.hasOwnProperty

/**
 * Keys that give access to the prototype chain (`Object.prototype`, `Function`, a class's prototype, ...).
 * Reading them through a rule would hand the rule's author a live reference to shared, mutable objects.
 * @param {*} key
 * @returns {boolean}
 */
export function isUnsafeKey (key) {
  return key === '__proto__' || key === 'constructor' || key === 'prototype'
}

/**
 * Whether `key` may be read from `obj` (which must not be null or undefined).
 * Ordinary keys always can; the keys above only if they are the object's own data, such as `{ "constructor": 1 }`.
 * This is a couple of string comparisons for the common case, so it is cheap enough for the hot path.
 * @param {*} obj
 * @param {*} key
 * @returns {boolean}
 */
export function readable (obj, key) {
  return !isUnsafeKey(key) || hasOwn.call(obj, key)
}

/**
 * Reads `obj[key]` unless that would reach the prototype chain, in which case it returns undefined.
 * @param {*} obj
 * @param {*} key
 * @returns {*}
 */
export function read (obj, key) {
  return readable(obj, key) ? obj[key] : undefined
}

/**
 * Whether every key is a literal that the compiler can read without a runtime check:
 * null (skipped), a number, a boolean, or a string that is not a prototype-chain key.
 * Anything else (an operator whose result is only known at runtime or after inlining, an array, ...) must go through the checked method.
 * @param {any[]} keys
 * @returns {boolean}
 */
export function allStaticSafeKeys (keys) {
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (key === null || typeof key === 'number' || typeof key === 'boolean') continue
    if (typeof key === 'string' && !isUnsafeKey(key)) continue
    return false
  }
  return true
}

/**
 * Whether any key in the list is one that the fast paths (which read without checking) must not be used for.
 * @param {any[]} keys
 * @returns {boolean}
 */
export function hasUnsafeKey (keys) {
  for (let i = 0; i < keys.length; i++) if (isUnsafeKey(keys[i])) return true
  return false
}
