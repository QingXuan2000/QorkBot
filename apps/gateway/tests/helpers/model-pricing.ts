import type { GatewayStore } from '../../src/modules/store/sqlite-store.js';
import { ModelPricingCatalog, type ModelPricingInput } from '../../src/modules/model/pricing-catalog.js';

/** Synchronous fixture facade. Production code submits pricing writes as storage commands. */
export class TestModelPricingCatalog extends ModelPricingCatalog {
  constructor(private readonly testStore: GatewayStore, now: () => number = Date.now,
    audit?: ConstructorParameters<typeof ModelPricingCatalog>[2]) {
    super(testStore, now, audit);
  }

  createRevision(input: ModelPricingInput) {
    return this.testStore.transaction((database) => this.createRevisionInTransaction(database, input));
  }
}
