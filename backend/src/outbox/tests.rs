use axum::http::StatusCode;
use mail_parser::MessageParser;
use serde_json::{Value, json};

use super::{
    drafts::{self, Attachment, Fields},
    mime, routes,
};
use crate::{api::ApiError, storage::Store};

fn ok<T>(result: Result<T, ApiError>) -> T {
    result.unwrap_or_else(|error| panic!("{} {}", error.0, error.1))
}

/// The IDs in a draft's `attachments` list.
fn uploads(draft: &drafts::Draft) -> Vec<String> {
    let draft = serde_json::to_value(draft).unwrap();
    draft["attachments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| file["id"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn saves_keep_uploads_made_at_the_saved_revision_and_free_the_limit() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(directory.path().to_path_buf()).await.unwrap();
    let user = store.provision("alice").await.unwrap();
    let db = store.mailbox(user).await.unwrap().db.clone();
    let draft = ok(drafts::create(&db, drafts::Mode::New, None, None, None).await);
    let draft: Value = serde_json::to_value(draft).unwrap();
    let id = draft["id"].as_str().unwrap();
    assert_eq!(draft["revision"], 1);
    let upload = || drafts::attach(&db, id, "file.txt".into(), "text/plain".into(), vec![1]);
    let mut files = Vec::new();
    for _ in 0..30 {
        let file = serde_json::to_value(ok(upload().await)).unwrap();
        files.push(file["id"].as_str().unwrap().to_owned());
    }
    let full = upload().await.err().unwrap();
    assert_eq!(full.0, StatusCode::PAYLOAD_TOO_LARGE);
    let save = |revision, attachment_ids: &[String]| {
        drafts::save(
            &db,
            id,
            revision,
            Fields {
                attachment_ids: attachment_ids.to_vec(),
                ..Fields::default()
            },
        )
    };
    // An autosave of revision 1 sent before the uploads returned keeps them for the client.
    assert_eq!(uploads(&ok(save(1, &[]).await)), files);
    // The next save adds one upload; it deletes the others, which revision 2 already listed.
    assert_eq!(uploads(&ok(save(2, &files[..1]).await)), &files[..1]);
    let added = serde_json::to_value(ok(upload().await)).unwrap();
    let added = added["id"].as_str().unwrap().to_owned();
    // Removing the attached file deletes it; the new upload stays until a later save.
    assert_eq!(uploads(&ok(save(3, &[]).await)), [added]);
    assert!(uploads(&ok(save(4, &[]).await)).is_empty());
}

#[test]
fn mime_roundtrips_unicode_and_keeps_bcc_out_of_submission() {
    let fields = Fields {
        to: vec!["recipient@example.test".into()],
        cc: vec!["copy@example.test".into()],
        bcc: vec!["secret@example.test".into()],
        subject: "Postroom 📨 ".repeat(20),
        text: "First line\r\n.\r\nLast line".into(),
        in_reply_to: Some("original@example.test".into()),
        references: vec!["<original@example.test>".into()],
        attachment_ids: vec!["synthetic".into()],
    };
    let id = "<postroom.draft@example.test>";
    for keep_bcc in [false, true] {
        let wire = mime::message(
            "draft",
            id,
            "sender@example.test",
            1_798_761_600_000,
            &fields,
            &[Attachment {
                filename: "kunde\u{AD}møde.txt".into(),
                content_type: "text/plain".into(),
                data: b"synthetic attachment".to_vec(),
            }],
            keep_bcc,
        );
        assert!(wire.is_ascii());
        let parsed = MessageParser::default().parse(&wire).unwrap();
        assert_eq!(parsed.message_id(), Some("postroom.draft@example.test"));
        assert_eq!(parsed.subject(), Some(fields.subject.as_str()));
        assert_eq!(
            parsed.in_reply_to().and_then(|ids| ids.first()),
            Some("original@example.test")
        );
        assert_eq!(parsed.body_text(0).as_deref(), Some(fields.text.as_str()));
        assert_eq!(parsed.bcc().is_some(), keep_bcc);
        let attachment = parsed.attachments().next().unwrap();
        assert_eq!(attachment.attachment_name(), Some("kunde\u{AD}møde.txt"));
        assert_eq!(&*attachment.decoded(), b"synthetic attachment");
    }
}

#[test]
fn operations_have_typed_openapi_requests_responses_and_camel_case_parameters() {
    aide::generate::infer_responses(true);
    aide::generate::extract_schemas(true);
    let mut spec = aide::openapi::OpenApi::default();
    let _router = routes().finish_api(&mut spec);
    let spec = serde_json::to_value(spec).unwrap();
    let paths = spec["paths"].as_object().unwrap();
    assert_eq!(paths.len(), 9);
    for (path, operations) in paths {
        for (verb, operation) in operations.as_object().unwrap() {
            assert!(
                operation["responses"]["200"]["content"]["application/json"]["schema"].is_object(),
                "{verb} {path}"
            );
            if verb == "put"
                || matches!(
                    path.as_str(),
                    "/api/drafts" | "/api/drafts/{id}/send" | "/api/drafts/{id}/attachments"
                ) && verb == "post"
            {
                assert!(
                    operation["requestBody"]["content"]["application/json"]["schema"].is_object(),
                    "{verb} {path}"
                );
            }
        }
    }
    let schemas = &spec["components"]["schemas"];
    assert_eq!(
        schemas["UpdateComposeSettings"]["properties"]["defaultAccount"]["type"],
        json!(["integer", "null"])
    );
    assert_eq!(
        paths["/api/configuration/mail/compose"]["patch"]["responses"]["404"]["content"]["application/json"]
            ["schema"]["$ref"],
        "#/components/schemas/Problem"
    );
    assert_eq!(
        schemas["DraftMirrorStatus"]["oneOf"]
            .as_array()
            .unwrap()
            .iter()
            .map(|variant| variant["const"].clone())
            .collect::<serde_json::Value>(),
        json!(["unavailable", "pending", "unconfirmed", "mirrored"])
    );
}
