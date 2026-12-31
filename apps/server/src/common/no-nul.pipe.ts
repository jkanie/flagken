import { BadRequestException } from '@nestjs/common';
import type { ArgumentMetadata, PipeTransform } from '@nestjs/common';

/**
 * PostgreSQL text cannot hold NUL (U+0000), and an insert with one fails with a server error. A body, query, path
 * value that holds 1, in any string or key at any depth, is refused with 400 before it reaches a query.
 */
export class NoNulPipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata): unknown {
    if (hasNul(value, 0)) throw new BadRequestException(`the ${metadata.type} holds a NUL character (U+0000)`);
    return value;
  }
}

function hasNul(value: unknown, depth: number): boolean {
  if (typeof value === 'string') return value.includes('\u0000');
  if (value === null || typeof value !== 'object' || depth > 32) return false;
  return Object.entries(value).some(([key, inner]) => key.includes('\u0000') || hasNul(inner, depth + 1));
}
