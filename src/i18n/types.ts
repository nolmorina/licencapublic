/** Same keys as T, any string values: what a translation of a namespace must satisfy. */
export type Shape<T> = { -readonly [K in keyof T]: T[K] extends string ? string : Shape<T[K]> };

/** Dot paths to the string leaves of T, e.g. "common.verdict.valid". */
export type Paths<T, P extends string = ""> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : Paths<T[K], `${P}${K}.`>;
}[keyof T & string];
