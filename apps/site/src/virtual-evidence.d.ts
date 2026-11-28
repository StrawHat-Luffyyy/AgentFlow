declare module "virtual:evidence" {
  // Typed in src/data.ts; an ambient declaration cannot import the schema types by relative path.
  const evidence: unknown;
  export default evidence;
}
