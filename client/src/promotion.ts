import { Observable, Subscriber } from "rxjs";
import { Board } from "./board";
import { Display } from "./display";
import { Input } from "./input";
import { Util } from "./util";

export class PickResult {
  code: number;
  type: string;
  constructor({ code = -1, type = "" }) {
    this.code = code;
    this.type = type;
  }
}

export class Promotion {
  input: Input;
  display: Display;
  board: Board;
  pickHandler: Subscriber<PickResult> | null = null;
  color: string;

  constructor(input: Input, display: Display, board: Board) {
    this.input = input;
    this.display = display;
    this.board = board;
    this.pickHandler = null;
    this.pick = this.pick.bind(this);
    this.pickCancel = this.pickCancel.bind(this);
    this.color = "";
  }
  pickCancel = (): void => {
    if (this.pickHandler != null) {
      this.pickHandler.next({ code: 2, type: "" });
      this.pickHandler = null;
      let el = $("#promotionPicker");
      if (el.hasClass("promotionPickerActive")) {
        el.removeClass("promotionPickerActive");
      }
      if (!el.hasClass("promotionPicker")) {
        el.addClass("promotionPicker");
      }
    }
  };

  pick = (_color: string, auto: boolean): Observable<PickResult> => {
    var obs: Observable<PickResult> = new Observable<PickResult>((_obs) => {
      this.pickCancel();
      this.color = _color;
      let types = ["rook", "bishop", "queen", "knight"];

      if (auto) {
        let type = types[Util.getRandomInt2(0, types.length - 1)];
        _obs.next({ code: 0, type: type + "-" + this.color });
        return;
      }
      this.pickHandler = _obs;
      let locs = ["a1", "a2", "a3", "a4"];
      $("#promotionPicker").removeClass("promotionPicker");
      $("#promotionPicker").addClass("promotionPickerActive");
      for (let i = 0; i < types.length; i++) {
        const type = types[i];
        let selector = "#pickboard>div>#a" + (i + 1);
        let otherC = type + "-" + Util.otherColor(this.color);
        let C = type + "-" + this.color;
        if ($(selector).hasClass(otherC)) {
          $(selector).removeClass(otherC);
        }
        if (!$(selector).hasClass(C)) {
          $(selector).addClass(C);
        }
        $(selector).one("click", (k) => {
          if (this.pickHandler != null) {
            let loc = k.target.id;
            for (let a = 0; a < locs.length; a++) {
              const _loc = locs[a];
              if (_loc == loc) {
                let _type = types[a];
                this.pickHandler?.next({ code: 0, type: _type + "-" + this.color });
                this.pickHandler = null;
                $("#promotionPicker").addClass("promotionPicker");
                $("#promotionPicker").removeClass("promotionPickerActive");
              }
            }
          }
        });
      }
    });
    return obs;
  };
  promote = (coords: string, color: string, auto: boolean): Observable<number> => {
    var obs: Observable<number> = new Observable<number>((_obs) => {
      this.board.select(coords, true);
      this.display.select(coords, true);
      this.pick(
        color,
        auto
      ).subscribe((pickResult) => {
        if (pickResult.code == 0) {
          let newStageId = Util.makeId(6);
          this.display.select(coords, true);
          Util.wrMove(
            this.board.history[this.board.history.length - 1],
            newStageId,
            coords,
            pickResult.type,
            "",
            "",
            0
          ).subscribe((success) => {
            if (success) {
              this.board.interrupt(this.display);
              this.display.select(coords, false);
              this.board.set(coords, pickResult.type, null);
              this.display.setPiece(coords, pickResult.type);
              this.board.history.push(newStageId);
              _obs.next(0);
            } else {
              _obs.next(1);
            }
          });
        } else {
          _obs.next(2);
        }
      });
    });
    return obs;
  };
}
