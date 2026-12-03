export interface PreparedContentProjection {
  validate(): void;
  publish(): void;
}

export type ContentProjectionCommit = (projection?: PreparedContentProjection) => Promise<void>;

/** Keep each preparation in its rollback scope until the complete batch is published. */
export async function commitContentProjections(
  preparations: Array<(commit: ContentProjectionCommit) => Promise<unknown>>,
  commit: ContentProjectionCommit,
): Promise<void> {
  const prepared: PreparedContentProjection[] = [];
  const finish: ContentProjectionCommit = async (publication) => {
    if (publication) prepared.push(publication);
    await commit({
      validate: () => { for (const item of prepared) item.validate(); },
      publish: () => { for (const item of prepared) item.publish(); },
    });
  };
  const prepare = preparations.reduceRight<ContentProjectionCommit>((next, stage) => async (publication) => {
    if (publication) prepared.push(publication);
    await stage(next);
  }, finish);
  await prepare();
}
