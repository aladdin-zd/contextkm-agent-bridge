use std::{io, time::Duration};

use anyhow::Result;
use crossterm::{
    event::{self, Event, KeyCode},
    execute,
    terminal::{EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode},
};
use ratatui::{
    Frame, Terminal,
    backend::CrosstermBackend,
    layout::{Constraint, Direction, Layout},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, List, ListItem, Paragraph, Tabs, Wrap},
};

use crate::{config::AppConfig, doctor, relay, store::Store};

const TABS: &[&str] = &["Pair", "Status", "Workspaces", "Tasks", "Devices", "Logs"];

pub async fn run(config: AppConfig) -> Result<()> {
    let store = Store::open(&config.state_dir)?;
    let mut app = AppState::default();
    enable_raw_mode()?;
    let mut stdout = io::stdout();
    execute!(stdout, EnterAlternateScreen)?;
    let backend = CrosstermBackend::new(stdout);
    let mut terminal = Terminal::new(backend)?;
    let result = loop {
        terminal.draw(|frame| draw(frame, &config, &store, &app))?;
        if event::poll(Duration::from_millis(200))? {
            match event::read()? {
                Event::Key(key) if key.code == KeyCode::Char('q') || key.code == KeyCode::Esc => {
                    break Ok(());
                }
                Event::Key(key) if key.code == KeyCode::Right => {
                    app.tab = (app.tab + 1) % TABS.len()
                }
                Event::Key(key) if key.code == KeyCode::Left => {
                    app.tab = app.tab.checked_sub(1).unwrap_or(TABS.len() - 1)
                }
                Event::Key(key) if key.code == KeyCode::Down => {
                    move_selection(&store, &mut app, 1)?
                }
                Event::Key(key) if key.code == KeyCode::Up => move_selection(&store, &mut app, -1)?,
                Event::Key(key) if matches!(key.code, KeyCode::Char('1'..='6')) => {
                    if let KeyCode::Char(ch) = key.code {
                        app.tab = ch.to_digit(10).unwrap_or(1) as usize - 1;
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('p') => {
                    let relay_url = config
                        .relay_url
                        .clone()
                        .unwrap_or_else(|| "https://agent.contextkm.com".into());
                    match relay::start_pairing(&relay_url, &config, None).await {
                        Ok(pairing) => {
                            crate::config::set_agent_token(&pairing.device_token).ok();
                            relay::write_agent_status(
                                &config,
                                serde_json::json!({
                                    "state": "waiting_for_approval",
                                    "relayUrl": relay_url,
                                    "resource": pairing.resource.clone(),
                                    "deviceId": pairing.device_id.clone(),
                                    "expiresAt": pairing.expires_at.clone(),
                                    "pairingCode": pairing.pairing_code.clone(),
                                    "generatedBy": "rust-tui",
                                }),
                            )
                            .ok();
                            app.message = format!(
                                "Pairing code {} for {} expires at {}. Start/keep the agent running to poll.",
                                pairing.pairing_code,
                                pairing
                                    .resource
                                    .unwrap_or_else(|| format!("{relay_url}/mcp")),
                                pairing.expires_at
                            );
                        }
                        Err(error) => app.message = format!("Pairing failed: {error}"),
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('d') => {
                    let disabled =
                        store.get_security_flag("runners_disabled")?.as_deref() == Some("1");
                    store
                        .set_security_flag("runners_disabled", if disabled { "0" } else { "1" })?;
                    store.add_audit_event(
                        if disabled {
                            "runners_enabled"
                        } else {
                            "runners_disabled"
                        },
                        serde_json::json!({ "source": "rust-tui" }),
                    )?;
                    app.message = if disabled {
                        "Runners enabled".into()
                    } else {
                        "Runners disabled".into()
                    };
                }
                Event::Key(key) if key.code == KeyCode::Char('m') => {
                    let manual = effective_local_approval(&config, &store);
                    let next_manual = !manual;
                    store.set_security_flag(
                        "require_local_approval",
                        if next_manual { "1" } else { "0" },
                    )?;
                    store.add_audit_event(
                        if next_manual {
                            "local_approval_manual"
                        } else {
                            "local_approval_auto"
                        },
                        serde_json::json!({ "source": "rust-tui" }),
                    )?;
                    app.message = if next_manual {
                        "Local approval set to manual".into()
                    } else {
                        "Local approval set to auto-run".into()
                    };
                }
                Event::Key(key) if key.code == KeyCode::Char('a') => {
                    approve_task_action(&store, &config, &mut app)?;
                }
                Event::Key(key) if key.code == KeyCode::Char('o') && app.tab == 2 => {
                    let mut saved = 0usize;
                    for root in &config.allowed_roots {
                        match store.upsert_folder_permission(
                            root,
                            Some("allowed root"),
                            crate::models::PermissionFlags { view: true, ..Default::default() },
                        ) {
                            Ok(_) => saved += 1,
                            Err(error) => {
                                app.message = format!("Expose root failed for {root}: {error}");
                                break;
                            }
                        }
                    }
                    if saved > 0 {
                        app.message =
                            format!("Exposed {saved} allowed root(s) with view-only permission");
                    } else if app.message.is_empty() {
                        app.message = "No allowed roots configured".into();
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('e') && app.tab == 2 => {
                    match selected_permission(&store, app.permission_index)? {
                        Some(permission) => {
                            let next_edit = !permission.can_edit;
                            let next_delete = if next_edit {
                                permission.can_delete
                            } else {
                                false
                            };
                            match store.upsert_folder_permission(
                                &permission.path,
                                permission.label.as_deref(),
                                crate::models::PermissionFlags {
                                    view: true,
                                    create: permission.can_create,
                                    edit: next_edit,
                                    delete: next_delete,
                                    shell: next_edit && permission.can_shell,
                                },
                            ) {
                                Ok(permission) => {
                                    app.message = format!(
                                        "Updated {} edit={} delete={}",
                                        permission.path, permission.can_edit, permission.can_delete
                                    )
                                }
                                Err(error) => app.message = format!("Edit toggle failed: {error}"),
                            }
                        }
                        None => app.message = "No folder permission selected".into(),
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('x') && app.tab == 2 => {
                    match selected_permission(&store, app.permission_index)? {
                        Some(permission) => {
                            let next_delete = !permission.can_delete;
                            match store.upsert_folder_permission(
                                &permission.path,
                                permission.label.as_deref(),
                                crate::models::PermissionFlags {
                                    view: true,
                                    create: permission.can_create,
                                    edit: permission.can_edit || next_delete,
                                    delete: next_delete,
                                    shell: permission.can_shell,
                                },
                            ) {
                                Ok(permission) => {
                                    app.message = format!(
                                        "Updated {} edit={} delete={}",
                                        permission.path, permission.can_edit, permission.can_delete
                                    )
                                }
                                Err(error) => {
                                    app.message = format!("Delete toggle failed: {error}")
                                }
                            }
                        }
                        None => app.message = "No folder permission selected".into(),
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('R') && app.tab == 2 => {
                    match selected_permission(&store, app.permission_index)? {
                        Some(permission) => match store.delete_folder_permission(&permission.id) {
                            Ok(true) => {
                                app.permission_index = app.permission_index.saturating_sub(1);
                                app.message =
                                    format!("Revoked folder exposure for {}", permission.path);
                            }
                            Ok(false) => {
                                app.message =
                                    format!("Permission {} was already gone", permission.id)
                            }
                            Err(error) => app.message = format!("Revoke failed: {error}"),
                        },
                        None => app.message = "No folder permission selected".into(),
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('c') && app.tab == 3 => {
                    match selected_task(&store, app.task_index)? {
                        Some(task) => match crate::tasks::cancel_task(&store, &task.id) {
                            Ok(task) => app.message = format!("Cancelled task {}", task.id),
                            Err(error) => app.message = format!("Cancel failed: {error}"),
                        },
                        None => app.message = "No task selected".into(),
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('l') && app.tab == 3 => {
                    match selected_task(&store, app.task_index)? {
                        Some(task) => {
                            app.log_task_id = Some(task.id.clone());
                            app.tab = 5;
                            app.message = format!("Showing log for {}", task.id);
                        }
                        None => app.message = "No task selected".into(),
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('g') && app.tab == 3 => {
                    match selected_task(&store, app.task_index)? {
                        Some(task) => match crate::tasks::show_changes_for_task(
                            &store,
                            &config,
                            &task.id,
                            Some(20_000),
                        ) {
                            Ok(diff) => {
                                app.message = format!(
                                    "{}: {} files, +{}, -{}, truncated={}",
                                    task.id,
                                    diff.summary.files,
                                    diff.summary.additions,
                                    diff.summary.removals,
                                    diff.truncated
                                );
                            }
                            Err(error) => app.message = format!("Diff failed: {error}"),
                        },
                        None => app.message = "No task selected".into(),
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('Y') && app.tab == 3 => {
                    match selected_task(&store, app.task_index)? {
                        Some(task) => {
                            match crate::tasks::apply_changes_to_source(&store, &config, &task.id) {
                                Ok(_) => {
                                    app.message = format!("Applied task {} to source", task.id)
                                }
                                Err(error) => app.message = format!("Apply failed: {error}"),
                            }
                        }
                        None => app.message = "No task selected".into(),
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('s') && app.tab == 4 => {
                    match selected_device(&store, app.device_index)? {
                        Some(device) if device.status == "active" => {
                            match store.update_device_status(&device.id, "paused") {
                                Ok(device) => app.message = format!("Paused device {}", device.id),
                                Err(error) => app.message = format!("Pause failed: {error}"),
                            }
                        }
                        Some(device) if device.status == "paused" => {
                            match store.update_device_status(&device.id, "active") {
                                Ok(device) => app.message = format!("Resumed device {}", device.id),
                                Err(error) => app.message = format!("Resume failed: {error}"),
                            }
                        }
                        Some(device) => {
                            app.message = format!(
                                "Device {} is {}; use CLI for revoke/rotate if needed",
                                device.id, device.status
                            )
                        }
                        None => app.message = "No device selected".into(),
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('r') && app.tab == 4 => {
                    match selected_device(&store, app.device_index)? {
                        Some(device) => match store.rotate_device_token(&device.id) {
                            Ok((device, token)) => {
                                app.message = format!(
                                    "Rotated device {}; new token starts {}...",
                                    device.id,
                                    token.chars().take(8).collect::<String>()
                                )
                            }
                            Err(error) => app.message = format!("Rotate failed: {error}"),
                        },
                        None => app.message = "No device selected".into(),
                    }
                }
                Event::Key(key) if key.code == KeyCode::Char('v') && app.tab == 4 => {
                    match selected_device(&store, app.device_index)? {
                        Some(device) if device.status == "revoked" => {
                            app.message = format!("Device {} is already revoked", device.id)
                        }
                        Some(device) => match store.update_device_status(&device.id, "revoked") {
                            Ok(device) => app.message = format!("Revoked device {}", device.id),
                            Err(error) => app.message = format!("Revoke failed: {error}"),
                        },
                        None => app.message = "No device selected".into(),
                    }
                }
                _ => {}
            }
        }
    };
    disable_raw_mode()?;
    execute!(terminal.backend_mut(), LeaveAlternateScreen)?;
    terminal.show_cursor()?;
    result
}

#[derive(Default)]
struct AppState {
    tab: usize,
    message: String,
    task_index: usize,
    device_index: usize,
    permission_index: usize,
    log_task_id: Option<String>,
}

fn draw(frame: &mut Frame<'_>, config: &AppConfig, store: &Store, app: &AppState) {
    let root = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(4),
            Constraint::Length(3),
            Constraint::Min(8),
            Constraint::Length(2),
        ])
        .split(frame.area());
    let title = Paragraph::new(vec![
        Line::from(vec![
            Span::styled("ContextKM ", Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD)),
            Span::styled("Agent Bridge", Style::default().fg(Color::White).add_modifier(Modifier::BOLD)),
            Span::raw("  Rust local cockpit"),
        ]),
        Line::from("q quit | p pair | o expose | e edit | x delete | R revoke folder | m approval | d kill | v revoke device"),
    ])
    .block(Block::default().borders(Borders::ALL).border_style(Style::default().fg(Color::DarkGray)));
    frame.render_widget(title, root[0]);

    let tabs = Tabs::new(TABS.iter().map(|tab| Line::from(*tab)).collect::<Vec<_>>())
        .select(app.tab)
        .style(Style::default().fg(Color::Gray))
        .highlight_style(
            Style::default()
                .fg(Color::Cyan)
                .add_modifier(Modifier::BOLD),
        )
        .block(Block::default().borders(Borders::ALL));
    frame.render_widget(tabs, root[1]);

    match app.tab {
        0 => draw_pair(frame, root[2], config),
        1 => draw_status(frame, root[2], config, store),
        2 => draw_workspaces(frame, root[2], store, app),
        3 => draw_tasks(frame, root[2], store, app),
        4 => draw_devices(frame, root[2], store, app),
        _ => draw_logs(frame, root[2], config, store, app),
    }

    frame.render_widget(
        Paragraph::new(if app.message.is_empty() {
            "Ready.".into()
        } else {
            app.message.clone()
        })
        .style(Style::default().fg(Color::Yellow)),
        root[3],
    );
}

fn draw_pair(frame: &mut Frame<'_>, area: ratatui::layout::Rect, config: &AppConfig) {
    let relay = config
        .relay_url
        .as_deref()
        .unwrap_or("https://agent.contextkm.com");
    let text = format!(
        "Resource: {}/mcp\n\nPress p to create a fresh hosted pairing code.\nOwner password: leave blank unless you administer the hosted relay.\n\nFor full polling, run:\ncodexbridge agent --relay-url {}\n\nOpenAI API key: {}",
        relay.trim_end_matches('/'),
        relay,
        if config.openai_api_key.is_some() {
            "configured locally"
        } else {
            "optional / not configured"
        }
    );
    frame.render_widget(card("Pairing", text), area);
}

fn draw_status(
    frame: &mut Frame<'_>,
    area: ratatui::layout::Rect,
    config: &AppConfig,
    store: &Store,
) {
    let checks = doctor::run(config);
    let disabled = store
        .get_security_flag("runners_disabled")
        .ok()
        .flatten()
        .as_deref()
        == Some("1");
    let manual_approval = effective_local_approval(config, store);
    let lines = checks
        .into_iter()
        .map(|check| {
            format!(
                "{} {:18} {}",
                if check.ok { "ok " } else { "bad" },
                check.name,
                check.detail
            )
        })
        .chain([
            format!("mode                 {}", config.bridge_mode),
            format!("direct tools         {}", config.direct_file_tools_enabled),
            format!("shell tool           {}", config.shell_tool_enabled),
            format!("runners disabled     {}", disabled),
            format!(
                "local approval       {}",
                if manual_approval {
                    "manual"
                } else {
                    "auto-run"
                }
            ),
            "hotkeys              d runner kill switch | m manual/auto approval".to_string(),
        ])
        .collect::<Vec<_>>()
        .join("\n");
    frame.render_widget(card("Live Status", lines), area);
}

fn draw_workspaces(
    frame: &mut Frame<'_>,
    area: ratatui::layout::Rect,
    store: &Store,
    app: &AppState,
) {
    let permissions = store.list_folder_permissions().unwrap_or_default();
    let items = permissions
        .into_iter()
        .enumerate()
        .map(|(index, perm)| {
            let marker = if index == app.permission_index {
                ">"
            } else {
                " "
            };
            let item = ListItem::new(format!(
                "{marker} {}  view={} edit={} delete={} shell={}{}  {}",
                perm.id,
                perm.can_view,
                perm.can_edit,
                perm.can_delete,
                perm.can_shell,
                if perm.can_view { "" } else { " BLOCKED" },
                perm.path
            ));
            if index == app.permission_index {
                item.style(
                    Style::default()
                        .fg(Color::Black)
                        .bg(Color::Cyan)
                        .add_modifier(Modifier::BOLD),
                )
            } else {
                item
            }
        })
        .collect::<Vec<_>>();
    frame.render_widget(
        List::new(items).block(
            Block::default()
                .title("Workspaces / o expose allowed roots | e edit | x delete | R revoke")
                .borders(Borders::ALL),
        ),
        area,
    );
}

fn draw_tasks(frame: &mut Frame<'_>, area: ratatui::layout::Rect, store: &Store, app: &AppState) {
    let tasks = store.list_tasks(None).unwrap_or_default();
    let items = tasks
        .into_iter()
        .take(20)
        .enumerate()
        .map(|(index, task)| {
            let marker = if index == app.task_index { ">" } else { " " };
            let item = ListItem::new(format!(
                "{marker} {}  {:24}  {}  [a approve | c cancel | l log | g diff | Y apply]",
                task.state,
                task.id,
                one_line(&task.prompt),
            ));
            if index == app.task_index {
                item.style(
                    Style::default()
                        .fg(Color::Black)
                        .bg(Color::Cyan)
                        .add_modifier(Modifier::BOLD),
                )
            } else {
                item
            }
        })
        .collect::<Vec<_>>();
    frame.render_widget(
        List::new(items).block(
            Block::default()
                .title("Tasks / Up-Down selects")
                .borders(Borders::ALL),
        ),
        area,
    );
}

fn draw_devices(frame: &mut Frame<'_>, area: ratatui::layout::Rect, store: &Store, app: &AppState) {
    let devices = store.list_devices().unwrap_or_default();
    let items = devices
        .into_iter()
        .enumerate()
        .map(|(index, device)| {
            let marker = if index == app.device_index { ">" } else { " " };
            let item = ListItem::new(format!(
                "{marker} {}  {}  {}  [s pause/resume | r rotate | v revoke]",
                device.status,
                device.id,
                device.name.unwrap_or_default()
            ));
            if index == app.device_index {
                item.style(
                    Style::default()
                        .fg(Color::Black)
                        .bg(Color::Cyan)
                        .add_modifier(Modifier::BOLD),
                )
            } else {
                item
            }
        })
        .collect::<Vec<_>>();
    frame.render_widget(
        List::new(items).block(
            Block::default()
                .title("Devices / s pause-resume | r rotate | v revoke")
                .borders(Borders::ALL),
        ),
        area,
    );
}

fn draw_logs(
    frame: &mut Frame<'_>,
    area: ratatui::layout::Rect,
    config: &AppConfig,
    store: &Store,
    app: &AppState,
) {
    let (title, text) = if let Some(task_id) = &app.log_task_id {
        (
            "Task Log",
            crate::tasks::read_task_log(store, config, task_id, Some(6_000))
                .unwrap_or_else(|error| format!("Could not read task log for {task_id}: {error}")),
        )
    } else {
        (
            "Logs / Agent Status",
            std::fs::read_to_string(
                std::path::Path::new(&config.state_dir).join("hosted-agent-status.json"),
            )
            .unwrap_or_else(|_| "No hosted agent status yet.".into()),
        )
    };
    frame.render_widget(card(title, text), area);
}

fn card(title: &'static str, text: String) -> Paragraph<'static> {
    Paragraph::new(text)
        .block(
            Block::default()
                .title(title)
                .borders(Borders::ALL)
                .border_style(Style::default().fg(Color::Blue)),
        )
        .wrap(Wrap { trim: false })
}

fn one_line(value: &str) -> String {
    let line = value.lines().next().unwrap_or_default();
    let mut chars = line.chars();
    let head = chars.by_ref().take(77).collect::<String>();
    if chars.next().is_some() {
        format!("{head}...")
    } else {
        line.to_string()
    }
}

fn move_selection(store: &Store, app: &mut AppState, direction: isize) -> Result<()> {
    let count = match app.tab {
        2 => store.list_folder_permissions()?.len(),
        3 => store.list_tasks(None)?.len().min(20),
        4 => store.list_devices()?.len(),
        _ => 0,
    };
    if count == 0 {
        return Ok(());
    }
    let index = match app.tab {
        2 => &mut app.permission_index,
        3 => &mut app.task_index,
        4 => &mut app.device_index,
        _ => return Ok(()),
    };
    let next = (*index as isize + direction).rem_euclid(count as isize) as usize;
    *index = next;
    Ok(())
}

fn effective_local_approval(config: &AppConfig, store: &Store) -> bool {
    match store
        .get_security_flag("require_local_approval")
        .ok()
        .flatten()
        .as_deref()
    {
        Some("1") => true,
        Some("0") => false,
        _ => config.require_local_approval,
    }
}

fn selected_task(store: &Store, index: usize) -> Result<Option<crate::models::TaskRecord>> {
    Ok(store.list_tasks(None)?.into_iter().take(20).nth(index))
}

fn selected_permission(
    store: &Store,
    index: usize,
) -> Result<Option<crate::models::FolderPermissionRecord>> {
    Ok(store.list_folder_permissions()?.into_iter().nth(index))
}

fn selected_device(
    store: &Store,
    index: usize,
) -> Result<Option<crate::models::BridgeDeviceRecord>> {
    Ok(store.list_devices()?.into_iter().nth(index))
}

fn approve_task_action(store: &Store, config: &AppConfig, app: &mut AppState) -> Result<()> {
    let selected = if app.tab == 3 {
        selected_task(store, app.task_index)?
    } else {
        store
            .list_tasks(None)?
            .into_iter()
            .find(|task| task.state == "awaiting_local_approval")
    };
    match selected {
        Some(task) if task.state == "awaiting_local_approval" => {
            match crate::tasks::approve_local_task(store, config, &task.id) {
                Ok(task) => app.message = format!("Approved local task {}", task.id),
                Err(error) => app.message = format!("Approve failed: {error}"),
            }
        }
        Some(task) if task.state == "needs_review" => {
            match crate::tasks::approve_followup(store, config, &task.id, Some(true), None) {
                Ok(task) => app.message = format!("Marked task {} approved", task.id),
                Err(error) => app.message = format!("Approve failed: {error}"),
            }
        }
        Some(task) => {
            app.message = format!("Task {} is {}; nothing to approve", task.id, task.state)
        }
        None => app.message = "No task selected or awaiting local approval".into(),
    }
    Ok(())
}
