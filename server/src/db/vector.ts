// pgvector helpers shared across the data layer. A vector column is written as a
// literal like '[0.1,0.2,0.3]' and compared with the <=> cosine operator. Both
// the facts store and the message/turn corpus embed, so this lives once here
// rather than duplicated per table.

export function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(",")}]`;
}
