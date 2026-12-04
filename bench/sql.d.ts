// wrangler bundles *.sql as text (see the [[rules]] entry in the bench wrangler templates).
declare module '*.sql' {
  const text: string;
  export default text;
}
