import type { FC } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import type { Photo } from "../services/ambient.ts";
import { Layout } from "./layout.tsx";

type PhotoPainterProps = {
  readonly gallery: readonly Photo[];
  readonly slide: { readonly id: string; readonly png: Buffer };
};

export const PhotoPainter: FC<PhotoPainterProps> = ({ gallery, slide }): JSX.Element => (
  <Layout title="PhotoPainter">
    <h1>Hallway PhotoPainter</h1>
    <form method="post" action="/photopainter">
      <section class="card frame-preview">
        <img src={`data:image/png;base64,${slide.png.toString("base64")}`} alt="Selected six-color portrait" width="240" height="400" />
        <div>
          <h2>Selected portrait</h2>
          <p>Use <strong>Resend</strong> in Home Assistant to put this photo on the frame. Choosing a photo here only changes the feed.</p>
          <p>At 6 AM Eastern, the frame switches to a new portrait.</p>
          <button type="submit" name="selection" value="next" class="button button-primary" disabled={gallery.length < 2}>Next portrait</button>
          <a href="/photopainter">Refresh preview</a>
        </div>
      </section>
      <section class="card">
        <h2>Choose an imported portrait</h2>
        <div class="frame-gallery">
          {gallery.map((photo, index): JSX.Element => (
            <button type="submit" name="selection" value={photo.id} disabled={photo.id === slide.id}
              aria-label={photo.id === slide.id ? "Selected portrait" : `Select portrait ${index + 1}`}>
              <img src={`/photopainter/thumbnails/${photo.id}`} alt="" loading="lazy" />
            </button>
          ))}
        </div>
      </section>
    </form>
  </Layout>
);
