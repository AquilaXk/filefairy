/*
 * Not part of the Rust source of github.com/monozukuri-ai/ezdwf (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446, MIT License, Copyright (c) 2026 neka-nat):
 * the Rust `Sheet` holds a `Vec` of normalized entities. Here a sheet of a DWF stream holds lists that build a normalized entity when it is read, from the
 * typed arrays of `w2d-entity-store.ts` (entry 530 of docs/policy-decisions.md), so that a sheet of 400,000 entities is not also 400,000 objects of the
 * normalized model. An array satisfies the same interface (a DWFx sheet and the tests keep arrays), and a list that is read twice builds the entities twice,
 * with equal values.
 */
import type { NormalizedEntity } from './normalized';

/** What the writers read of the entities of a sheet. */
export interface NormalizedEntityList extends Iterable<NormalizedEntity> {
  readonly length: number;
  at(index: number): NormalizedEntity | undefined;
  map<T>(visit: (entity: NormalizedEntity, index: number) => T): T[];
  filter(test: (entity: NormalizedEntity, index: number) => boolean): NormalizedEntity[];
  flatMap<T>(visit: (entity: NormalizedEntity, index: number) => readonly T[]): T[];
  find(test: (entity: NormalizedEntity, index: number) => boolean): NormalizedEntity | undefined;
  some(test: (entity: NormalizedEntity, index: number) => boolean): boolean;
}

/** A list whose entity at an index is built when asked for. */
export abstract class LazyEntityList implements NormalizedEntityList {
  abstract readonly length: number;

  abstract at(index: number): NormalizedEntity | undefined;

  *[Symbol.iterator](): Iterator<NormalizedEntity> {
    for (let index = 0; index < this.length; index += 1) yield this.at(index) as NormalizedEntity;
  }

  map<T>(visit: (entity: NormalizedEntity, index: number) => T): T[] {
    const out: T[] = new Array(this.length);
    for (let index = 0; index < out.length; index += 1) out[index] = visit(this.at(index) as NormalizedEntity, index);
    return out;
  }

  filter(test: (entity: NormalizedEntity, index: number) => boolean): NormalizedEntity[] {
    const out: NormalizedEntity[] = [];
    for (let index = 0; index < this.length; index += 1) {
      const entity = this.at(index) as NormalizedEntity;
      if (test(entity, index)) out.push(entity);
    }
    return out;
  }

  flatMap<T>(visit: (entity: NormalizedEntity, index: number) => readonly T[]): T[] {
    const out: T[] = [];
    for (let index = 0; index < this.length; index += 1) out.push(...visit(this.at(index) as NormalizedEntity, index));
    return out;
  }

  find(test: (entity: NormalizedEntity, index: number) => boolean): NormalizedEntity | undefined {
    for (let index = 0; index < this.length; index += 1) {
      const entity = this.at(index) as NormalizedEntity;
      if (test(entity, index)) return entity;
    }
    return undefined;
  }

  some(test: (entity: NormalizedEntity, index: number) => boolean): boolean {
    return this.find(test) !== undefined;
  }
}

/** The lists one after the other as one list. */
export class ChainedEntityList extends LazyEntityList {
  readonly length: number;

  constructor(private readonly parts: readonly NormalizedEntityList[]) {
    super();
    this.length = parts.reduce((sum, part) => sum + part.length, 0);
  }

  at(index: number): NormalizedEntity | undefined {
    if (!Number.isInteger(index) || index < 0) return undefined;
    let rest = index;
    for (const part of this.parts) {
      if (rest < part.length) return part.at(rest);
      rest -= part.length;
    }
    return undefined;
  }

  override *[Symbol.iterator](): Iterator<NormalizedEntity> {
    for (const part of this.parts) yield* part;
  }
}

/** Another list with each entity passed through `change` as it is read. */
export class MappedEntityList extends LazyEntityList {
  readonly length: number;

  constructor(
    private readonly source: NormalizedEntityList,
    private readonly change: (entity: NormalizedEntity) => NormalizedEntity
  ) {
    super();
    this.length = source.length;
  }

  at(index: number): NormalizedEntity | undefined {
    const entity = this.source.at(index);
    return entity === undefined ? undefined : this.change(entity);
  }

  override *[Symbol.iterator](): Iterator<NormalizedEntity> {
    for (const entity of this.source) yield this.change(entity);
  }
}
