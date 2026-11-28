import { findHostProgram } from "../../shared/host-program-path.js";

const PACKAGE_OFFICE_DIRECTORY = "/usr/lib/libreoffice/program";

export function selectOfficeFixture(required: boolean): string | null {
  const office = findHostProgram("soffice", { PATH: required ? PACKAGE_OFFICE_DIRECTORY : "/usr/local/bin:/usr/bin:/bin" }, "linux");
  if (office === null && required) throw new Error(`The live office pipe case requires the pinned package executable at ${PACKAGE_OFFICE_DIRECTORY}/soffice`);
  return office;
}
