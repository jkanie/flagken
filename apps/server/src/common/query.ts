import { BadRequestException } from '@nestjs/common';
import type { ArgumentMetadata, PipeTransform } from '@nestjs/common';

/**
 * A query parameter given twice (?q=a&q=b) arrives as an array, which a query would compare with a text column and
 * fail on in PostgreSQL. The parameters that take 1 value refuse it with 400.
 */
export class OneValuePipe implements PipeTransform<unknown, string | undefined> {
  transform(value: unknown, metadata: ArgumentMetadata): string | undefined {
    if (Array.isArray(value)) throw new BadRequestException(`${metadata.data ?? 'a query parameter'} is given more than once`);
    return value as string | undefined;
  }
}
