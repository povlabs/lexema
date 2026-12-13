// Vite's `?raw` import: a file's bytes as one string (src/tagger/italian.ts).
declare module "*?raw" {
  const text: string;
  export default text;
}
