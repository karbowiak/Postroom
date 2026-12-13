//! Typed access to the per-user tables that more than one module shares. A module that owns a
//! table keeps its own queries; shared tables are read and written through here.

pub(crate) mod accounts;
pub(crate) mod configuration;
pub(crate) mod work;
