use super::{MailFolderRequest, provider::encode_name, validate};

#[test]
fn folder_requests_reject_other_variant_fields_and_unsafe_names() {
    let request_id = "12345678-9abc-4def-8123-456789abcdef";
    let invalid = serde_json::json!({
        "action": "create", "path": "Fixture", "requestId": request_id,
        "destination": "Invalid"
    });
    assert!(serde_json::from_value::<MailFolderRequest>(invalid).is_err());
    for path in ["", "  ", "inBoX", "Folder\r\nNOOP", "Control\0Name"] {
        let input = MailFolderRequest::Delete {
            mail_account_id: Some(1),
            request_id: request_id.into(),
            path: path.into(),
        };
        assert!(validate(input).is_err(), "{path:?}");
    }
}

#[test]
fn mailbox_names_encode_modified_utf7() {
    assert_eq!(encode_name("Work/Café & docs"), "Work/Caf&AOk- &- docs");
    assert_eq!(encode_name("仕事/😀"), "&TtVOiw-/&2D3eAA-");
}
