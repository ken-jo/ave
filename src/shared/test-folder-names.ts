/**
 * Folders below the project root whose key files a program may read with nobody there (owner, 2027-01-02: "테스트 폴더의 키는 열기").
 * The settings text names them. `.env` files stay closed there too.
 */
export const TEST_FOLDER_NAMES = ["test", "tests", "__tests__", "spec", "specs", "fixture", "fixtures", "__fixtures__", "testdata", "test-data", "test_data"] as const;
