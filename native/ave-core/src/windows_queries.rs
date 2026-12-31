//! Fresh OS facts only. No filesystem opens, privileged decisions or retained mappings.
#[path = "../../windows-path-kind/src/os_queries.rs"]
mod os_queries;

fn mapping(result: Result<Vec<u16>, u32>) -> Result<Option<String>, ()> {
    const ERROR_FILE_NOT_FOUND: u32 = 2;
    match result {
        Ok(value) if !value.is_empty() => Ok(Some(String::from_utf16_lossy(&value))),
        Err(ERROR_FILE_NOT_FOUND) => Ok(None),
        _ => Err(()),
    }
}

pub(crate) fn query(operation: &str, drive: Option<&str>) -> Result<Option<String>, ()> {
    match (operation, drive) {
        ("dosDevice", Some(drive)) => {
            let [letter, b':'] = drive.as_bytes() else {
                return Err(());
            };
            if !letter.is_ascii_alphabetic() {
                return Err(());
            }
            mapping(os_queries::dos_device_mapping(&[u16::from(*letter), 58]))
        }
        ("systemDirectory", None) => os_queries::system_directory().map(Some).map_err(|_| ()),
        ("oemCodePage", None) => Ok(Some(os_queries::oem_code_page().to_string())),
        _ => Err(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unrecognized_or_malformed_queries() {
        for value in ["", "C", "0:", "C::", r"C:\", "C:\0", "aa:", " :"] {
            assert!(query("dosDevice", Some(value)).is_err());
        }
        assert!(query("dosDevice", None).is_err());
        for operation in ["systemDirectory", "oemCodePage", "unknown"] {
            assert!(query(operation, Some("C:")).is_err());
        }
        assert!(query("unknown", None).is_err());
    }

    #[test]
    fn only_a_missing_device_is_an_absent_mapping() {
        assert_eq!(mapping(Err(2)), Ok(None));
        assert!(mapping(Err(5)).is_err());
        assert!(mapping(Err(122)).is_err());
        assert!(mapping(Ok(Vec::new())).is_err());
    }

    #[test]
    fn reads_native_facts_for_the_system_drive() {
        let path = query("systemDirectory", None).unwrap().unwrap();
        let drive = &path[..2];
        let device = query("dosDevice", Some(drive)).unwrap().unwrap();
        assert_eq!(
            query("dosDevice", Some(&drive.to_ascii_lowercase())),
            Ok(Some(device))
        );
        let page = query("oemCodePage", None).unwrap().unwrap();
        assert!(page.parse::<u32>().unwrap() > 0);
    }
}
