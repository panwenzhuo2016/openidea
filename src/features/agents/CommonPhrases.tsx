import { useEffect, useId, useRef, useState } from "react";
import { useTx } from "@/platform/i18n";
import { Dialog, Icon, IconButton, Popup, T } from "@/ui";
import { PHRASES_KEY, readCommonPhrases, saveCommonPhrases, useCommonPhrases } from "./commonPhrasesStore";
import styles from "./CommonPhrases.module.css";

// 选择或管理常用语
export function CommonPhrases({ disabled, onInsert }: { disabled?: boolean; onInsert: (text: string) => void }) {
  const tx = useTx();
  const inputId = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const phrases = useCommonPhrases((state) => state.phrases);
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<"duplicate" | "storage" | null>(null);

  useEffect(() => {
    // 同步其他窗口的常用语
    const sync = (event: StorageEvent) => {
      if (event.key !== PHRASES_KEY && event.key !== null) return;
      // 读取本机保存的常用语
      useCommonPhrases.setState({ phrases: readCommonPhrases() });
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  // 关闭新增常用语窗口
  const closeAdd = () => {
    setAdding(false);
    setValue("");
    setError(null);
  };

  // 新增常用语
  const add = () => {
    const phrase = value;
    if (!phrase.trim()) return;
    // 读取本机保存的常用语
    const current = readCommonPhrases();
    if (current.includes(phrase)) {
      setError("duplicate");
      return;
    }
    try {
      // 保存常用语并反查结果
      saveCommonPhrases([...current, phrase]);
      // 关闭新增常用语窗口
      closeAdd();
    } catch {
      setError("storage");
    }
  };

  // 删除指定常用语
  const remove = (phrase: string) => {
    try {
      // 读取本机保存的常用语
      const current = readCommonPhrases();
      // 保存常用语并反查结果
      saveCommonPhrases(current.filter((item) => item !== phrase));
      setError(null);
    } catch {
      setError("storage");
    }
  };

  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={styles.trigger}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setError(null);
          setOpen((shown) => !shown);
        }}
      >
        <T>Common phrases</T>
        <Icon name="chevron-down" size={12} />
      </button>
      <Popup
        open={open}
        anchor={anchor}
        placement="top-start"
        onClose={() => setOpen(false)}
        aria-label={tx("Common phrases")}
        className={styles.popup}
        restoreFocus={false}
      >
        <div className={styles.list}>
          {phrases.map((phrase) => (
            <div className={styles.row} key={phrase}>
              <button
                type="button"
                className={styles.phrase}
                title={phrase}
                onClick={() => {
                  setOpen(false);
                  // 在光标位置插入常用语
                  onInsert(phrase);
                }}
              >
                {phrase}
              </button>
              <IconButton
                icon="trash"
                size="small"
                title={tx("Delete phrase: {phrase}").replace("{phrase}", phrase)}
                onClick={() => {
                  // 删除指定常用语
                  remove(phrase);
                }}
              />
            </div>
          ))}
          <button
            type="button"
            className={styles.add}
            onClick={() => {
              setOpen(false);
              setError(null);
              setAdding(true);
            }}
          >
            <Icon name="plus" size={14} /> <T>Add phrase</T>
          </button>
          {error === "storage" && (
            <div role="alert" className={styles.error}>
              <T>Could not save common phrases.</T>
            </div>
          )}
        </div>
      </Popup>
      {adding && (
        <Dialog
          open
          onClose={closeAdd}
          title={tx("Add phrase")}
          width={480}
          buttons={[
            {
              label: "Save",
              role: "default",
              disabled: !value.trim(),
              onClick: () => {
                // 新增常用语
                add();
              },
            },
            { label: "Cancel", role: "cancel", onClick: closeAdd },
          ]}
        >
          <div className={styles.dialog}>
            <label htmlFor={inputId}>
              <T>Phrase text</T>
            </label>
            <textarea
              id={inputId}
              className={styles.input}
              value={value}
              autoFocus
              onChange={(event) => {
                setValue(event.target.value);
                setError(null);
              }}
            />
            {error && (
              <div role="alert" className={styles.error}>
                <T>{error === "duplicate" ? "This phrase already exists." : "Could not save common phrases."}</T>
              </div>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
