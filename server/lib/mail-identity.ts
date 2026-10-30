// Annotations deliberately have no foreign key to the disposable IMAP cache.
// Message-ID + content hash identifies copies across folders, moves and reindexing.
export const identitySQL = (alias = 'm') =>
  `(coalesce(${alias ? alias + '.' : ''}message_id,'') || char(10) || ${alias ? alias + '.' : ''}content_hash)`
