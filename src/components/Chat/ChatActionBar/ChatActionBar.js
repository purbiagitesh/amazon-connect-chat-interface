import * as React from "react";
import {FormattedMessage} from "react-intl";
import styled from "styled-components";
import PT from "prop-types";
import {Button} from "connect-core";
import {CONTACT_STATUS} from "connect-constants";
import * as DOMPurify from "dompurify";

export const ACTION_BAR_HEIGHT = "85px";

const Actions = styled.div`
  background: var(--ac-widget-footer-backgroundcolor, ${props => props.theme.palette.dustyGray});
  height: var(--ac-widget-global-footerheight, ${ACTION_BAR_HEIGHT});
`;

const FooterWrapper = styled.div`
  order: 3;
  @media (max-width: 640px) {
    position: absolute;
    left: 0;
    bottom: 0;
    right: 0;
  }
`;

const ButtonWrapper = styled.div`
  display: flex;
  justify-content: center;
  flex-direction: row;
  height: 100%;
  align-items: center;
  > button {
    min-width: 85px;
    margin: ${props => props.theme.spacing.mini};
  }
`;

const ActionButton = styled(Button)`
  margin: ${props => props.theme.spacing.small};
  width: ${props => (props.col ? 100 / props.col - 7 + "%" : "")};
  color: var(--ac-widget-footer-button-textcolor, inherit);
  border-color: var(--ac-widget-footer-button-bordercolor, inherit);
  background: var(--ac-widget-footer-button-backgroundcolor, inherit);
`;

// Mitigates XSS: footerConfig is brand-integration config, not raw customer
// input, but it's still an unsanitized dangerouslySetInnerHTML sink - same
// DOMPurify pattern already used for interactive message fields in helper.js.
function createMarkup(content) {
  return {__html: DOMPurify.sanitize(content)};
}

export default class ChatActionBar extends React.Component {

  constructor() {
    super();
    if (window.connect && window.connect.LogManager) {
      this.logger = window.connect.LogManager.getLogger({prefix: "ChatInterface-ChatActionBar"});
    }
  }

  static propTypes = {
    contactStatus: PT.string.isRequired,
    onEndChat: PT.func,
    onClose: PT.func,
    footerConfig: PT.object
  };

  static defaultProps = {
    onEndChat: () => { },
    onClose: () => { },
    footerConfig: {}
  };

  componentDidMount() {
    this.logger && this.logger.info("Component mounted.")
  }

  render() {
    const {
      contactStatus,
      onEndChat,
      onClose,
      footerConfig
    } = this.props;

    if (footerConfig.render) {
      const content = footerConfig.render(this.props);
      return footerConfig.isHTML ? <FooterWrapper dangerouslySetInnerHTML={createMarkup(content)} />
        : <FooterWrapper>{content}</FooterWrapper>
    }

    return (
      <FooterWrapper className="footer">
        <Actions>
          <ButtonWrapper>
            {(contactStatus === CONTACT_STATUS.CONNECTED ||
              contactStatus === CONTACT_STATUS.CONNECTING) && (
                <React.Fragment>
                  <ActionButton
                    col="2"
                    type="default"
                    onClick={onEndChat}
                  >
                    <span>
                      <FormattedMessage
                          id="Chat.EndChat"
                          defaultMessage="End chat"
                      />
                    </span>
                  </ActionButton>
                </React.Fragment>
              )}

            {contactStatus === CONTACT_STATUS.ENDED &&
              <React.Fragment>
                <ActionButton
                  col="2"
                  type="default"
                  onClick={onClose}
                >
                  <span>
                    <FormattedMessage
                        id="Chat.Close"
                        defaultMessage="Close"
                    />
                  </span>
                </ActionButton>
              </React.Fragment>

            }
          </ButtonWrapper>
        </Actions>
      </FooterWrapper>
    );
  }
}
