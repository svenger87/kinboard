use tauri::{webview::WebviewWindowBuilder, WebviewUrl};
use url::Url;

fn trial_config() -> Result<(Url, bool), String> {
    let mut args = std::env::args().skip(1);
    let raw = args
        .next()
        .ok_or_else(|| "Usage: cargo run -- <server-url> [--fullscreen]".to_owned())?;
    let fullscreen = match args.next().as_deref() {
        None => false,
        Some("--fullscreen") => true,
        _ => return Err("Expected optional --fullscreen flag".to_owned()),
    };
    if args.next().is_some() {
        return Err("Too many arguments".to_owned());
    }
    let url = Url::parse(&raw).map_err(|error| format!("Invalid server URL: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Server URL must be an absolute http:// or https:// URL".to_owned());
    }
    Ok((url, fullscreen))
}

fn main() {
    let (url, fullscreen) = trial_config().unwrap_or_else(|error| {
        eprintln!("{error}");
        std::process::exit(2);
    });

    tauri::Builder::default()
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Tiedenwerk Tauri Trial")
                .inner_size(1280.0, 800.0)
                .fullscreen(fullscreen)
                .decorations(!fullscreen)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Tauri trial failed");
}
