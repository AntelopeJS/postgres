import { expect } from "chai";

import { ExternalWriteFailure } from "../../implementations/database/external-errors";

const ACCOUNTS = { schema: "sales", table: "accounts", key: undefined };

const FOREIGN_KEY_FAILURES = [
  {
    detail: 'Key (id)=(1) is still referenced from table "items".',
    isDelete: false,
    kind: "referenced",
  },
  {
    detail: 'Key (owner)=(7) is not present in table "owners".',
    isDelete: true,
    kind: "reference",
  },
  {
    detail:
      "La clé (id)=(1) est toujours référencée à partir de la table « items ».",
    isDelete: true,
    kind: "referenced",
  },
  {
    detail: "La clé (owner)=(7) n'est pas présente dans la table « owners ».",
    isDelete: false,
    kind: "reference",
  },
];

describe("a foreign key failure on an external relation", () => {
  for (const { detail, isDelete, kind } of FOREIGN_KEY_FAILURES) {
    const verb = isDelete ? "a delete" : "another write";
    it(`is '${kind}' on ${verb} for: ${detail}`, () => {
      const error = {
        code: "23503",
        constraint: "items_account_fkey",
        message: "violates foreign key constraint",
        detail,
      };
      expect(ExternalWriteFailure(error, ACCOUNTS, isDelete))
        .to.have.property("kind")
        .that.equals(kind);
    });
  }
});
