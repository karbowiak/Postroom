use aide::axum::{ApiRouter, routing::get_with};
use axum::{Json, extract::State};
use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize, de};

use crate::{
    api::{Actor, ApiError, Body, Server},
    db::configuration::{self, Area},
};

pub(crate) fn routes() -> ApiRouter<Server> {
    ApiRouter::new().api_route(
        "/api/configuration/appearance",
        get_with(get_appearance, |op| {
            op.summary("Read the display settings.").description(
                "Returns the signed-in user's color schemes, accent, fonts, sizes and motion settings. \
                 A setting that was never saved has its default value.",
            )
        })
        .patch_with(save_appearance, |op| {
            op.summary("Change some display settings.").description(
                "Applies the supplied settings to the saved ones and returns the full result. \
                 Omitted settings keep their values, and `accentCustom: null` clears a saved color. \
                 Connected live clients receive a `settings` event when a value changes. \
                 Returns 400 for an unknown field, a value out of range or a custom accent without a color.",
            )
        }),
    )
}

// The variants carry no doc comments on purpose: documented unit variants turn the schema's
// plain `enum` list into a `oneOf`, and clients read these settings as plain string lists.

/// Color scheme for dark mode, named after its theme. The default is `postroom-dark`.
#[derive(Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum DarkScheme {
    #[default]
    PostroomDark,
    Midnight,
    CatppuccinMocha,
    CatppuccinMacchiato,
    CatppuccinFrappe,
    TokyoNight,
    TokyoStorm,
    TokyoMoon,
    NordDark,
    RosePine,
    RosePineMoon,
    GruvboxDark,
    Dracula,
    SolarizedDark,
    EverforestDark,
    KanagawaWave,
    GithubDark,
}

/// Color scheme for light mode, named after its theme. The default is `postroom-light`.
#[derive(Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum LightScheme {
    #[default]
    PostroomLight,
    CatppuccinLatte,
    TokyoDay,
    NordLight,
    RosePineDawn,
    GruvboxLight,
    Alucard,
    SolarizedLight,
    EverforestLight,
    KanagawaLotus,
    GithubLight,
}

/// Accent palette for highlights and controls. `scheme` uses the accent of the color scheme and
/// is the default. `custom` uses the color in `accentCustom`.
#[derive(Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum Accent {
    Emerald,
    Teal,
    Cyan,
    Sky,
    Blue,
    Indigo,
    Violet,
    Fuchsia,
    Pink,
    Rose,
    Orange,
    Amber,
    #[default]
    Scheme,
    Custom,
}

/// Overall interface scale, from smallest to largest. The default is `default`.
#[derive(Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum InterfaceScale {
    Small,
    #[default]
    Default,
    Large,
    Larger,
}

/// Font for message text in the reader. The default, `interface`, uses the interface font.
#[derive(Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum ReadingFont {
    #[default]
    Interface,
    Literata,
    SourceSerif,
    Newsreader,
    Atkinson,
    Mono,
}

/// Font for interface text. The default is `public-sans`. `system` uses the operating system font.
#[derive(Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum InterfaceFont {
    #[default]
    PublicSans,
    Inter,
    Geist,
    Atkinson,
    IbmPlex,
    Manrope,
    Nunito,
    System,
}

/// Spacing of rows and controls. The default is `comfortable`.
#[derive(Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum AppearanceDensity {
    #[default]
    Comfortable,
    Compact,
}

/// Shape of control corners, from most to least round. The default is `rounded`.
#[derive(Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum AppearanceCorners {
    #[default]
    Rounded,
    Soft,
    Square,
}

/// Elevation of interface surfaces. The default is `elevated`.
#[derive(Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum AppearanceDepth {
    #[default]
    Elevated,
    Flat,
}

/// Amount of motion in transitions. The default is `full`.
#[derive(Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum AppearanceMotion {
    #[default]
    Full,
    Reduced,
}

/// Display settings for the signed-in user.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Appearance {
    /// Color scheme for dark mode.
    scheme_dark: DarkScheme,
    /// Color scheme for light mode.
    scheme_light: LightScheme,
    /// Accent palette, the scheme color or a custom color.
    accent: Accent,
    /// Six-digit hex color with a leading `#`. A custom accent requires a color.
    #[schemars(regex(pattern = "^#[0-9a-fA-F]{6}$"))]
    accent_custom: Option<String>,
    /// Overall interface scale.
    scale: InterfaceScale,
    /// Message text size in pixels, from 13 through 20.
    #[serde(deserialize_with = "whole_number")]
    #[schemars(with = "u8", range(min = 13, max = 20))]
    reading_size: u8,
    /// Font used in the reader.
    reading_font: ReadingFont,
    /// Spacing of rows and controls.
    density: AppearanceDensity,
    /// Shape of control corners.
    corners: AppearanceCorners,
    /// Font used for interface text.
    font: InterfaceFont,
    /// Elevation of interface surfaces.
    depth: AppearanceDepth,
    /// Background glow strength, from off at 0 to 100.
    #[serde(deserialize_with = "whole_number")]
    #[schemars(with = "u8", range(max = 100))]
    glow: u8,
    /// Amount of motion in transitions.
    motion: AppearanceMotion,
}

fn whole_number<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u8, D::Error> {
    // JSON Schema and the Nitro reference accept numerically integral JSON numbers such as 15.0.
    let value = f64::deserialize(deserializer)?;
    if (0.0..=f64::from(u8::MAX)).contains(&value) && value.fract() == 0.0 {
        Ok(value as u8)
    } else {
        Err(de::Error::custom("expected an unsigned integer"))
    }
}

impl Default for Appearance {
    fn default() -> Self {
        Self {
            scheme_dark: DarkScheme::default(),
            scheme_light: LightScheme::default(),
            accent: Accent::default(),
            accent_custom: None,
            scale: InterfaceScale::default(),
            reading_size: 15,
            reading_font: ReadingFont::default(),
            density: AppearanceDensity::default(),
            corners: AppearanceCorners::default(),
            font: InterfaceFont::default(),
            depth: AppearanceDepth::default(),
            glow: 60,
            motion: AppearanceMotion::default(),
        }
    }
}

impl Appearance {
    fn validate(&self) -> Result<(), &'static str> {
        if self.accent_custom.as_deref().is_some_and(|color| {
            !color.strip_prefix('#').is_some_and(|hex| {
                hex.len() == 6 && hex.bytes().all(|digit| digit.is_ascii_hexdigit())
            })
        }) {
            return Err("Use a six-digit hex color.");
        }
        if matches!(self.accent, Accent::Custom) && self.accent_custom.is_none() {
            return Err("Pick a custom accent color.");
        }
        if !(13..=20).contains(&self.reading_size) {
            return Err("Choose a reading size from 13 to 20.");
        }
        if self.glow > 100 {
            return Err("Choose a glow strength from 0 to 100.");
        }
        Ok(())
    }
}

/// A partial change to the display settings. Only supplied settings change. Set accentCustom to
/// null to clear a saved color.
#[derive(Deserialize, JsonSchema)]
#[serde(transparent)]
struct AppearanceUpdate(
    #[schemars(with = "Appearance")] serde_json::Map<String, serde_json::Value>,
);

impl Area for Appearance {
    const PREFIX: &'static str = "appearance";
}

/// Read the signed-in user's display settings.
async fn get_appearance(
    Actor(user): Actor,
    State(server): State<Server>,
) -> Result<Json<Appearance>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut conn = mailbox.db.acquire().await.map_err(ApiError::internal)?;
    let settings = configuration::read(&mut conn)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(settings))
}

/// Apply a partial change against the latest settings in a single transaction.
async fn save_appearance(
    Actor(user): Actor,
    State(server): State<Server>,
    Body(AppearanceUpdate(changes)): Body<AppearanceUpdate>,
) -> Result<Json<Appearance>, ApiError> {
    let mailbox = server
        .store
        .mailbox(user)
        .await
        .map_err(ApiError::internal)?;
    let mut tx = mailbox
        .db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(ApiError::internal)?;
    let current: Appearance = configuration::read(&mut tx)
        .await
        .map_err(ApiError::internal)?;
    let mut values = serde_json::to_value(current).map_err(ApiError::internal)?;
    values
        .as_object_mut()
        .expect("appearance is an object")
        .extend(changes);
    let appearance: Appearance = serde_json::from_value(values)
        .map_err(|_| ApiError::bad("Provide valid appearance settings."))?;
    appearance.validate().map_err(ApiError::bad)?;
    let changed = configuration::write(&mut tx, &appearance)
        .await
        .map_err(ApiError::internal)?;
    if !changed.is_empty() {
        crate::live::publish(&mut *tx, crate::live::Topic::Settings)
            .await
            .map_err(ApiError::internal)?;
    }
    tx.commit().await.map_err(ApiError::internal)?;
    Ok(Json(appearance))
}
